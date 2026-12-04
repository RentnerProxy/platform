// oxlint-disable-next-line import/no-unassigned-import -- Notification configuration and queue persistence are server-only.
import '@tanstack/react-start/server-only'

import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
    NOTIFICATION_LIMITS,
    NOTIFICATION_SETTINGS_KEY,
    NOTIFICATION_STATE_KEY,
    NOTIFICATION_STATE_METADATA_KEY,
} from '@/config/notifications.config.ts'
import { systemSettings } from '@/db/schema.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import { certificateEventCursorSchema } from '@/server/Controller/certificates.validation.ts'
import { createNotificationState } from './incident-engine.ts'
import { NotificationDomainError } from './notification.errors.ts'
import { DEFAULT_NOTIFICATION_CONFIGURATION } from './notification-settings.ts'
import { storedNotificationConfigurationSchema } from './notification-settings.validation.ts'
import {
    backupDeliveryReservationSchema,
    notificationStateSchema,
    pendingAppChangeSchema,
    storedNotificationStateSchema,
} from './notification-state.validation.ts'
import type {
    NotificationRuntime,
    StoredNotificationConfiguration,
} from './Types/notification-internal.types.ts'

const storedRuntimeSchema = z.strictObject({
    version: z.literal(1),
    engine: storedNotificationStateSchema,
    certificateCursor: certificateEventCursorSchema.nullable(),
    collectionLease: z
        .strictObject({
            token: z.uuid(),
            expiresAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        })
        .nullable(),
})
const runtimeSchema: z.ZodType<NotificationRuntime> = storedRuntimeSchema.extend({
    engine: notificationStateSchema,
})

const runtimeMetadataSchema = z.strictObject({
    version: z.literal(1),
    baseRevision: z.string().min(1).max(128),
    backupDeliveryReservation: backupDeliveryReservationSchema.optional(),
    pendingAppChanges: z
        .record(z.uuid(), pendingAppChangeSchema)
        .refine(
            (changes) =>
                Object.keys(changes).length <=
                NOTIFICATION_LIMITS.incidents + NOTIFICATION_LIMITS.handoverIncidents,
        ),
})

// An old image writes the v1 row without the sidecar. Even a write of identical JSON must
// invalidate the newer metadata. The UUID and precise timestamp also distinguish recreated
// rows and prevent a reused transaction ID from making an old sidecar current.
const runtimeRevision = sql<string>`concat(${systemSettings.id}, ':', ${systemSettings}.xmin::text,
    ':', extract(epoch from ${systemSettings.updatedAt}))`

function createRuntime(): NotificationRuntime {
    return {
        version: 1,
        engine: createNotificationState(),
        certificateCursor: null,
        collectionLease: null,
    }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    try {
        return schema.parse(typeof value === 'string' ? JSON.parse(value) : value)
    } catch {
        throw new NotificationDomainError('configuration_unavailable')
    }
}

async function readSetting<T>(
    transaction: AuthTransaction,
    key: string,
    initial: T,
    schema: z.ZodType<T>,
    lock: boolean,
): Promise<T> {
    const query = transaction
        .select({ value: systemSettings.value })
        .from(systemSettings)
        .where(eq(systemSettings.key, key))
        .limit(1)
    const [row] = lock ? await query.for('update') : await query
    if (row) return parse(schema, row.value)
    if (!lock) return structuredClone(initial)
    // Existing settings need one locking read. Initialize only a genuinely absent row,
    // then re-read under its lock in case a competing initializer inserted first.
    await transaction
        .insert(systemSettings)
        .values({ key, value: sql`${initial}` })
        .onConflictDoNothing({ target: systemSettings.key })
    const [created] = await query.for('update')
    if (!created) throw new NotificationDomainError('configuration_unavailable')
    return parse(schema, created.value)
}

async function writeSetting<T>(
    transaction: AuthTransaction,
    key: string,
    value: T,
    schema: z.ZodType<T>,
): Promise<void> {
    const validated = parse(schema, value)
    await transaction
        .update(systemSettings)
        .set({ value: sql`${validated}`, updatedAt: new Date() })
        .where(eq(systemSettings.key, key))
}

export function readNotificationConfiguration(
    transaction: AuthTransaction,
): Promise<StoredNotificationConfiguration> {
    return readSetting(
        transaction,
        NOTIFICATION_SETTINGS_KEY,
        DEFAULT_NOTIFICATION_CONFIGURATION,
        storedNotificationConfigurationSchema,
        false,
    )
}
export function lockNotificationConfiguration(
    transaction: AuthTransaction,
): Promise<StoredNotificationConfiguration> {
    return readSetting(
        transaction,
        NOTIFICATION_SETTINGS_KEY,
        DEFAULT_NOTIFICATION_CONFIGURATION,
        storedNotificationConfigurationSchema,
        true,
    )
}
export function writeNotificationConfiguration(
    transaction: AuthTransaction,
    value: StoredNotificationConfiguration,
): Promise<void> {
    return writeSetting(
        transaction,
        NOTIFICATION_SETTINGS_KEY,
        value,
        storedNotificationConfigurationSchema,
    )
}
export function readNotificationRuntime(
    transaction: AuthTransaction,
): Promise<NotificationRuntime> {
    return readRuntime(transaction, false)
}
export function lockNotificationRuntime(
    transaction: AuthTransaction,
): Promise<NotificationRuntime> {
    return readRuntime(transaction, true)
}

async function readRuntime(
    transaction: AuthTransaction,
    lock: boolean,
): Promise<NotificationRuntime> {
    const query = transaction
        .select({ value: systemSettings.value, revision: runtimeRevision })
        .from(systemSettings)
        .where(eq(systemSettings.key, NOTIFICATION_STATE_KEY))
        .limit(1)
    let [base] = lock ? await query.for('update') : await query
    if (!base) {
        const initial = createRuntime()
        if (!lock) return initial
        await transaction
            .insert(systemSettings)
            .values({ key: NOTIFICATION_STATE_KEY, value: sql`${initial}` })
            .onConflictDoNothing({ target: systemSettings.key })
        const [created] = await query.for('update')
        if (!created) throw new NotificationDomainError('configuration_unavailable')
        base = created
    }

    // Read after acquiring the base lock so a READ COMMITTED waiter sees the sidecar
    // written by the transaction that just released that lock.
    const [sidecar] = await transaction
        .select({ value: systemSettings.value })
        .from(systemSettings)
        .where(
            and(
                eq(systemSettings.key, NOTIFICATION_STATE_METADATA_KEY),
                sql`${systemSettings.value}->>'baseRevision' = ${base.revision}`,
            ),
        )
        .limit(1)
    const runtime: NotificationRuntime = parse(storedRuntimeSchema, base.value)
    if (!sidecar) return runtime
    const { backupDeliveryReservation, pendingAppChanges } = parse(
        runtimeMetadataSchema,
        sidecar.value,
    )
    if (backupDeliveryReservation)
        runtime.engine.backupDeliveryReservation = backupDeliveryReservation
    for (const incident of runtime.engine.incidents) {
        const pending = pendingAppChanges[incident.id]
        if (pending) incident.pendingAppChange = pending
    }
    return parse(runtimeSchema, runtime)
}

export async function writeNotificationRuntime(
    transaction: AuthTransaction,
    value: NotificationRuntime,
): Promise<void> {
    const validated = parse(runtimeSchema, value)
    const { backupDeliveryReservation, incidents, ...baseEngine } = validated.engine
    const pendingAppChanges = Object.fromEntries(
        incidents.flatMap(({ id, pendingAppChange }) =>
            pendingAppChange ? [[id, pendingAppChange] as const] : [],
        ),
    )
    const base = {
        ...validated,
        engine: {
            ...baseEngine,
            incidents: incidents.map(({ pendingAppChange: _pending, ...incident }) => incident),
        },
    }
    const [written] = await transaction
        .update(systemSettings)
        .set({ value: sql`${base}`, updatedAt: new Date() })
        .where(eq(systemSettings.key, NOTIFICATION_STATE_KEY))
        .returning({ revision: runtimeRevision })
    if (!written) throw new NotificationDomainError('configuration_unavailable')
    if (!backupDeliveryReservation && Object.keys(pendingAppChanges).length === 0) {
        await transaction
            .delete(systemSettings)
            .where(eq(systemSettings.key, NOTIFICATION_STATE_METADATA_KEY))
        return
    }
    const metadata = sql`${{
        version: 1,
        baseRevision: written.revision,
        backupDeliveryReservation,
        pendingAppChanges,
    }}`
    await transaction
        .insert(systemSettings)
        .values({ key: NOTIFICATION_STATE_METADATA_KEY, value: metadata })
        .onConflictDoUpdate({ target: systemSettings.key, set: { value: metadata } })
}
