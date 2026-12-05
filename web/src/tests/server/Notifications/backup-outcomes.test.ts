import { expect, test } from 'bun:test'
import { NOTIFICATION_LIMITS } from '@/config/notifications.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { getAllowedNotificationCategories } from '@/lib/Notifications/notification-access.ts'
import { getNotificationDeliveryState } from '@/lib/Notifications/delivery-state.ts'
import { cancelHostAvailabilityIncidents } from '@/server/Notifications/host-availability.ts'
import { enqueueBackupOutcomeNotifications } from '@/server/Notifications/backup-outcomes.ts'
import {
    admitNotificationIncidents,
    createNotificationState,
    claimNotificationDelivery,
    finishNotificationDelivery,
} from '@/server/Notifications/incident-engine.ts'
import { filterNotificationConfigurationByOwnerAccess } from '@/server/Notifications/notification-access.ts'
import { claimNotificationTestDelivery } from '@/server/Notifications/notification-test.ts'
import { seedHistoricalHostOutage } from '@/tests/Helpers/historicalHostOutage.ts'
import { notificationStateSchema } from '@/server/Notifications/notification-state.validation.ts'
import type { ManagedBackupAuditEvent } from '@/lib/Backups/Types/backups.types.ts'
import type { NotificationEngineConfiguration } from '@/server/Notifications/Types/notification-state.types.ts'
import type { StoredNotificationConfiguration } from '@/server/Notifications/Types/notification-internal.types.ts'

let counter = 100
const id = () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`
const channel = {
    id: id(),
    name: 'Backup results',
    kind: 'webhook' as const,
    revision: 1,
    enabled: true,
    events: ['backup'] as const,
    minimumSeverity: 'warning' as const,
    thresholdSeconds: 0,
    recovery: true,
}
const configuration: NotificationEngineConfiguration = {
    enabled: true,
    pausedAfterRestore: false,
    channels: [channel],
}
const event = (
    kind: ManagedBackupAuditEvent['kind'] = 'succeeded',
    sequence = 1,
): ManagedBackupAuditEvent => ({ sequence, kind, jobId: id(), actorId: null, at: 1000 })
const enqueue = (events: ManagedBackupAuditEvent[], config = configuration) =>
    enqueueBackupOutcomeNotifications(createNotificationState(), config, events, 2000, id)

// These are terminal job results, not failure/recovery transitions.
test('the first successful backup creates an honest success delivery without a fake incident', () => {
    const outcome = event()
    const result = enqueue([outcome])
    expect(result.accepted).toBe(1)
    expect(result.queued).toBe(1)
    expect(result.state.incidents).toEqual([])
    expect(result.state.deliveries[0]?.payload).toMatchObject({
        category: 'backup',
        resourceId: outcome.jobId,
        type: 'success',
        severity: 'info',
        code: 'backup_succeeded',
        failures: 0,
    })
    expect(notificationStateSchema.safeParse(result.state).success).toBe(true)
    const delivery = result.state.deliveries[0]!
    expect(
        getNotificationDeliveryState(
            {
                id: delivery.id,
                incidentId: delivery.payload.incidentId,
                channelId: delivery.channelId,
                channelRevision: delivery.channelRevision,
                type: delivery.payload.type,
                category: delivery.payload.category,
                resourceId: delivery.payload.resourceId,
                status: delivery.status,
                attempts: delivery.attempts,
                updatedAt: delivery.updatedAt,
                error: delivery.error,
            },
            undefined,
        ),
    ).toBe('backup_succeeded')
})

test('failed and interrupted jobs each get a failure event and a later success needs no prior delivered failure', () => {
    const result = enqueue([event('failed'), event('interrupted', 2), event('succeeded', 3)])
    expect(result.state.deliveries.map((delivery) => delivery.payload.code)).toEqual([
        'backup_failed',
        'backup_failed',
        'backup_succeeded',
    ])
    expect(result.state.incidents).toHaveLength(0)
    expect(
        result.state.deliveries
            .map((delivery) => delivery.payload.incidentId)
            .every((value, index, all) => all.indexOf(value) === index),
    ).toBe(true)
})

test('subscription, severity and recovery settings are explicit for one-shot outcomes', () => {
    const critical = {
        ...configuration,
        channels: [{ ...channel, minimumSeverity: 'critical' as const }],
    }
    expect(enqueue([event('failed')], critical).queued).toBe(0)
    expect(enqueue([event('succeeded')], critical).queued).toBe(1)
    expect(
        enqueue([event('succeeded')], {
            ...configuration,
            channels: [{ ...channel, recovery: false }],
        }).queued,
    ).toBe(0)
    expect(
        enqueue([event('failed')], {
            ...configuration,
            channels: [{ ...channel, events: ['ddns'] }],
        }).queued,
    ).toBe(0)
})

test('failure threshold delays from outcome time and does not restart its clock on late ingestion', () => {
    const config = { ...configuration, channels: [{ ...channel, thresholdSeconds: 10 }] }
    const outcome = event('failed')
    const result = enqueueBackupOutcomeNotifications(
        createNotificationState(),
        config,
        [outcome],
        2000,
        id,
    )
    expect(result.state.deliveries[0]?.nextAttemptAt).toBe(11000)
    expect(claimNotificationDelivery(result.state, config, 10999, id).delivery).toBeNull()
    expect(claimNotificationDelivery(result.state, config, 11000, id).delivery?.payload.code).toBe(
        'backup_failed',
    )
    const late = enqueueBackupOutcomeNotifications(
        createNotificationState(),
        config,
        [outcome],
        12000,
        id,
    )
    expect(late.state.deliveries[0]?.nextAttemptAt).toBe(12000)
    expect(enqueue([event()], config).state.deliveries[0]?.nextAttemptAt).toBe(2000)
})

test.each([{ enabled: false }, { pausedAfterRestore: true }])(
    'disabled/restore-paused policy consumes audit events without later notification replay: %j',
    (policy) => {
        const result = enqueue([event('failed'), event()], { ...configuration, ...policy })
        expect(result.accepted).toBe(2)
        expect(result.queued).toBe(0)
        expect(result.state.deliveries).toHaveLength(0)
    },
)

test('backup category requires its domain view permission and owner revocation blocks pending queue claims', () => {
    expect(getAllowedNotificationCategories([PERMISSIONS.NOTIFICATIONS_MANAGE])).not.toContain(
        'backup',
    )
    expect(getAllowedNotificationCategories([PERMISSIONS.BACKUPS_VIEW])).toContain('backup')
    const ownerId = id()
    const stored: StoredNotificationConfiguration = {
        ...configuration,
        version: 1,
        revision: 1,
        channels: [
            {
                ...channel,
                ownerUserId: ownerId,
                destination: { ciphertext: 'fixture', iv: 'fixture' },
                hasAuthorization: false,
            },
        ],
    }
    const effective = filterNotificationConfigurationByOwnerAccess(
        stored,
        new Map([[ownerId, { permissions: [PERMISSIONS.APP_ACCESS] }]]),
    )
    expect(effective.channels).toHaveLength(0)
    expect(enqueue([event()], effective).queued).toBe(0)
    const pending = enqueue([event()]).state
    const revoked = claimNotificationDelivery(pending, effective, 2001, id)
    expect(revoked.delivery).toBeNull()
    expect(revoked.state.deliveries[0]?.status).toBe('cancelled')
})

test('standalone outcome deliveries retain existing durable retries and completion handling', () => {
    const state = enqueue([event()]).state
    const claimed = claimNotificationDelivery(state, configuration, 2000, id)
    expect(claimed.delivery?.payload.type).toBe('success')
    const retried = finishNotificationDelivery(
        claimed.state,
        configuration,
        claimed.delivery!.leaseToken,
        { success: false, code: 'destination_unavailable', retryable: true },
        2001,
    )
    expect(retried.deliveries[0]?.status).toBe('pending')
    const resumed = claimNotificationDelivery(
        notificationStateSchema.parse(JSON.parse(JSON.stringify(retried))),
        configuration,
        40000,
        id,
    )
    const delivered = finishNotificationDelivery(
        resumed.state,
        configuration,
        resumed.delivery!.leaseToken,
        { success: true },
        40001,
    )
    expect(delivered.deliveries[0]?.status).toBe('succeeded')
    expect(delivered.incidents).toHaveLength(0)
})

test('queue overflow stops at the accepted event prefix and never drops remaining outcomes', () => {
    const events = Array.from({ length: NOTIFICATION_LIMITS.deliveries + 1 }, (_, index) =>
        event('succeeded', index + 1),
    )
    const result = enqueue(events)
    expect(result.accepted).toBe(NOTIFICATION_LIMITS.deliveries)
    expect(result.queued).toBe(NOTIFICATION_LIMITS.deliveries)
    expect(result.state.deliveries.at(-1)?.payload.resourceId).toBe(events[255]!.jobId!)
    expect(
        result.state.deliveries.some(
            (delivery) => delivery.payload.resourceId === events[256]?.jobId,
        ),
    ).toBe(false)
})

test('partial fanout rejection only persists a bounded hold and consumes no IDs', () => {
    const initial = enqueue(
        Array.from({ length: 255 }, (_, index) => event('succeeded', index + 1)),
    ).state
    const before = structuredClone(initial)
    let ids = 0
    const result = enqueueBackupOutcomeNotifications(
        initial,
        { ...configuration, channels: [channel, { ...channel, id: id() }] },
        [event()],
        2000,
        () => {
            ids++
            return id()
        },
    )
    expect(result.accepted).toBe(0)
    expect(result.queued).toBe(0)
    const { backupDeliveryReservation, ...retained } = result.state
    expect(backupDeliveryReservation).toEqual({
        count: NOTIFICATION_LIMITS.platformDeliveryReserve,
        expiresAt: 2000 + NOTIFICATION_LIMITS.backupDeliveryReservationMs,
    })
    expect(retained).toEqual(before)
    expect(initial).toEqual(before)
    expect(ids).toBe(0)
})

test.each([
    2,
    NOTIFICATION_LIMITS.platformDeliveryReserve,
    NOTIFICATION_LIMITS.platformDeliveryReserve + 1,
])(
    'a %i-channel backup holds slots against app refill and admits the complete outcome on retry',
    checkBackupFanout,
)

function checkBackupFanout(fanout: number) {
    const now = 2_000
    const appSlots = NOTIFICATION_LIMITS.deliveries - NOTIFICATION_LIMITS.platformDeliveryReserve
    const appChannel = {
        ...channel,
        id: id(),
        events: ['app_incident'] as const,
        appCategories: ['example.monitor/disk'],
    }
    const backupChannels = Array.from({ length: fanout }, () => ({
        ...channel,
        id: id(),
        thresholdSeconds: 120,
    }))
    const mixed = { ...configuration, channels: [appChannel, ...backupChannels] }
    // Keep platform work pending so one more application delivery must drain for this fanout.
    const queuedPlatform = Math.max(0, NOTIFICATION_LIMITS.platformDeliveryReserve + 1 - fanout)
    const initial = enqueue(
        Array.from({ length: queuedPlatform }, () => event('failed')),
        {
            ...configuration,
            channels: [backupChannels[0]!],
        },
    ).state
    initial.incidents = Array.from({ length: appSlots + 1 }, (_, index) => ({
        id: id(),
        category: 'app_incident',
        resourceId: `installation:disk-${index}`,
        severity: 'error',
        startedAt: now,
        observedAt: now,
        evidence: 'disk pressure',
        failures: 1,
        recoveredAt: null,
        recoveryEvidence: null,
        channels: [],
        app: {
            installationId: 'installation',
            appId: 'example.monitor',
            categoryId: 'disk',
            categoryName: 'Disk',
            key: `disk-${index}`,
            title: 'Low disk space',
            message: 'A new disk is almost full.',
            resource: null,
        },
    }))
    admitNotificationIncidents(initial, mixed, now, id)
    expect(initial.deliveries).toHaveLength(appSlots + queuedPlatform)
    expect(initial.backupDeliveryReservation).toBeUndefined()
    const outcome = event('succeeded', 2)
    const ids: string[] = []
    const makeId = () => {
        const nextId = id()
        ids.push(nextId)
        return nextId
    }
    const blocked = enqueueBackupOutcomeNotifications(
        initial,
        mixed,
        [event('started'), outcome],
        now,
        makeId,
    )
    expect(blocked).toMatchObject({ accepted: 1, queued: 0, changed: true })
    expect(blocked.state.deliveries).toEqual(initial.deliveries)
    expect(ids).toHaveLength(0)
    const firstExpiry = now + NOTIFICATION_LIMITS.backupDeliveryReservationMs
    expect(blocked.state.backupDeliveryReservation).toEqual({
        count: Math.max(fanout, NOTIFICATION_LIMITS.platformDeliveryReserve),
        expiresAt: firstExpiry,
    })

    const retryAt = now + 15_000
    const renewed = enqueueBackupOutcomeNotifications(
        notificationStateSchema.parse(JSON.parse(JSON.stringify(blocked.state))),
        mixed,
        [outcome],
        retryAt,
        makeId,
    )
    expect(renewed).toMatchObject({ accepted: 0, queued: 0, changed: true })
    expect(ids).toHaveLength(0)
    expect(renewed.state.backupDeliveryReservation?.expiresAt).toBe(
        retryAt + NOTIFICATION_LIMITS.backupDeliveryReservationMs,
    )
    const claimed = claimNotificationDelivery(renewed.state, mixed, retryAt, id)
    expect(claimed.delivery?.payload.category).toBe('app_incident')
    const drained = finishNotificationDelivery(
        claimed.state,
        mixed,
        claimed.delivery!.leaseToken,
        { success: true },
        retryAt + 1,
    )
    admitNotificationIncidents(drained, mixed, firstExpiry, id)
    expect(drained.incidents.at(-1)?.channels).toEqual([])
    expect(() =>
        claimNotificationTestDelivery(drained, mixed, appChannel.id, firstExpiry, makeId),
    ).toThrow('configuration_unavailable')
    expect(ids).toHaveLength(0)

    const expired = structuredClone(drained)
    admitNotificationIncidents(
        expired,
        mixed,
        renewed.state.backupDeliveryReservation!.expiresAt,
        id,
    )
    expect(expired.incidents.at(-1)?.channels).toHaveLength(1)

    const consumed = enqueueBackupOutcomeNotifications(
        drained,
        { ...mixed, enabled: false },
        [outcome],
        firstExpiry,
        makeId,
    )
    expect(consumed).toMatchObject({ accepted: 1, queued: 0, changed: true })
    expect(consumed.state.backupDeliveryReservation).toBeUndefined()
    expect(ids).toHaveLength(0)

    const accepted = enqueueBackupOutcomeNotifications(
        drained,
        mixed,
        [outcome],
        firstExpiry,
        makeId,
    )
    expect(accepted).toMatchObject({ accepted: 1, queued: fanout, changed: true })
    expect(accepted.state.backupDeliveryReservation).toBeUndefined()
    const receipts = accepted.state.deliveries.filter(
        (delivery) => delivery.payload.resourceId === outcome.jobId,
    )
    expect(ids).toHaveLength(fanout + 1)
    expect(receipts.map((delivery) => delivery.channelId)).toEqual(backupChannels.map((c) => c.id))
    expect(receipts.map((delivery) => delivery.id)).toEqual(ids.slice(1))
    expect(receipts.every((delivery) => delivery.payload.incidentId === ids[0])).toBe(true)

    const next = claimNotificationDelivery(accepted.state, mixed, firstExpiry + 1, id)
    const released = finishNotificationDelivery(
        next.state,
        mixed,
        next.delivery!.leaseToken,
        { success: true },
        firstExpiry + 2,
    )
    admitNotificationIncidents(released, mixed, firstExpiry + 3, id)
    expect(released.incidents.at(-1)?.channels).toHaveLength(1)
}

test('nonterminal history is consumed and payloads contain only allowlisted outcome fields', () => {
    const outcome = event('failed')
    const result = enqueue([event('requested'), event('started'), outcome, event('pruned')])
    expect(result.accepted).toBe(4)
    expect(result.queued).toBe(1)
    expect(Object.keys(result.state.deliveries[0]!.payload).toSorted()).toEqual(
        [
            'category',
            'code',
            'failures',
            'id',
            'incidentId',
            'occurredAt',
            'resourceId',
            'schemaVersion',
            'severity',
            'startedAt',
            'type',
        ].toSorted(),
    )
})

test('maximum 86400 second delay preserves the real admission time and a full immutable retry lifetime', () => {
    const config = { ...configuration, channels: [{ ...channel, thresholdSeconds: 86400 }] }
    const outcome = event('failed')
    const now = outcome.at
    const due = now + 86400 * 1000
    const state = enqueueBackupOutcomeNotifications(
        createNotificationState(),
        config,
        [outcome],
        now,
        id,
    ).state
    expect(state.deliveries[0]).toMatchObject({
        createdAt: now,
        updatedAt: now,
        backupAvailableAt: due,
        nextAttemptAt: due,
    })
    expect(claimNotificationDelivery(state, config, due - 1, id).delivery).toBeNull()
    const first = claimNotificationDelivery(state, config, due, id)
    expect(first.delivery).not.toBeNull()
    const afterLease = claimNotificationDelivery(
        first.state,
        config,
        due + NOTIFICATION_LIMITS.leaseMs,
        id,
    )
    expect(afterLease.delivery).toBeNull()
    expect(afterLease.state.deliveries[0]?.status).toBe('pending')
    const retryAt = afterLease.state.deliveries[0]!.nextAttemptAt
    const retry = claimNotificationDelivery(afterLease.state, config, retryAt, id)
    expect(retry.delivery).not.toBeNull()
    const failed = finishNotificationDelivery(
        retry.state,
        config,
        retry.delivery!.leaseToken,
        { success: false, code: 'destination_unavailable', retryable: true },
        retryAt + 1,
    )
    expect(failed.deliveries[0]?.status).toBe('pending')
    expect(failed.deliveries[0]?.backupAvailableAt).toBe(due)
    const expired = claimNotificationDelivery(
        failed,
        config,
        due + NOTIFICATION_LIMITS.deliveryLifetimeMs,
        id,
    )
    expect(expired.delivery).toBeNull()
    expect(expired.state.deliveries[0]?.status).toBe('failed')
})

test('backup scheduling state cannot extend incident lifetimes or move beyond the configured maximum delay', () => {
    const state = enqueue([event()]).state
    const wrongCategory = structuredClone(state)
    wrongCategory.deliveries[0]!.payload = {
        ...wrongCategory.deliveries[0]!.payload,
        category: 'ddns',
    }
    expect(notificationStateSchema.safeParse(wrongCategory).success).toBe(false)
    state.deliveries[0]!.backupAvailableAt = state.deliveries[0]!.createdAt + 86400 * 1000 + 1
    expect(notificationStateSchema.safeParse(state).success).toBe(false)
})

test('host availability incidents and standalone backup outcomes coexist through claim and completion', () => {
    const mixed = {
        ...configuration,
        channels: [{ ...channel, events: ['backup', 'host_availability'] as const }],
    }
    const hostId = id()
    const hostIncidentId = id()
    const state = seedHistoricalHostOutage(
        createNotificationState(),
        mixed,
        {
            incidentId: hostIncidentId,
            proxyHostId: hostId,
            startedAt: 1000,
            occurredAt: 2000,
            failures: 2,
            host: {
                policyId: id(),
                policyVersion: id(),
                contextProof: 'sha256:' + 'a'.repeat(64),
                contextRevision: 'sha256:' + 'b'.repeat(64),
                domain: 'upstream.example.test',
                failureCode: 'upstream_timeout',
                detectedAt: new Date(2000).toISOString(),
                recoveryStartedAt: null,
                managementPath: '/proxy-hosts',
            },
        },
        2000,
        id,
    )
    expect(state.incidents).toHaveLength(1)
    expect(state.deliveries).toHaveLength(1)
    const merged = enqueueBackupOutcomeNotifications(state, mixed, [event()], 2000, id)
    expect(merged.state.incidents).toHaveLength(1)
    expect(merged.state.deliveries).toHaveLength(2)
    expect(notificationStateSchema.safeParse(merged.state).success).toBe(true)
    const cancelledHost = cancelHostAvailabilityIncidents(
        merged.state,
        new Set([hostIncidentId]),
        2001,
    )
    const afterCancellation = claimNotificationDelivery(cancelledHost, mixed, 2002, id)
    expect(afterCancellation.delivery?.payload.category).toBe('backup')
    const backupRetried = finishNotificationDelivery(
        afterCancellation.state,
        mixed,
        afterCancellation.delivery!.leaseToken,
        { success: false, code: 'destination_unavailable', retryable: true },
        2003,
    )
    expect(
        backupRetried.deliveries.find((delivery) => delivery.payload.category === 'backup'),
    ).toMatchObject({ status: 'pending', backupAvailableAt: 2000 })
    const hostClaim = claimNotificationDelivery(merged.state, mixed, 2000, id)
    expect(hostClaim.delivery?.payload.category).toBe('host_availability')
    const hostDelivered = finishNotificationDelivery(
        hostClaim.state,
        mixed,
        hostClaim.delivery!.leaseToken,
        { success: true },
        2001,
    )
    const backupClaim = claimNotificationDelivery(hostDelivered, mixed, 2002, id)
    expect(backupClaim.delivery?.payload.category).toBe('backup')
    expect(backupClaim.delivery?.payload.host).toBeUndefined()
    const completed = finishNotificationDelivery(
        backupClaim.state,
        mixed,
        backupClaim.delivery!.leaseToken,
        { success: true },
        2003,
    )
    expect(completed.deliveries.map((delivery) => delivery.status)).toEqual([
        'succeeded',
        'succeeded',
    ])
    expect(completed.incidents[0]?.id).toBe(hostIncidentId)
    expect(completed.incidents[0]?.channels[0]?.failure).toBe('succeeded')
    expect(
        getAllowedNotificationCategories([PERMISSIONS.BACKUPS_VIEW, PERMISSIONS.PROXY_HOSTS_VIEW]),
    ).toEqual(['proxy_configuration', 'backup', 'host_availability'])
})
