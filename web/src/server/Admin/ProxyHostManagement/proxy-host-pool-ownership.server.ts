import '@tanstack/react-start/server-only'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
    appRuntimeGenerations,
    appRuntimeInstallations,
    appRuntimeOwnedProxyHosts,
    proxyHosts,
    systemSettings,
} from '@/db/schema.ts'
import { appRecordId } from '@/lib/AppUi/identifiers.ts'
import { assertDiscoveryHostEditable } from '@/server/Admin/DockerDiscovery/discovery-storage.server.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import { lockProxyRuntimeSettings } from '@/server/ProxyRuntime/proxy-runtime-settings.ts'
import { ProxyHostDomainError } from './proxy-hosts.errors.ts'

const keyPrefix = 'proxy_upstream_pool_owner_v1:'
const poolControl = z.union([
    z.strictObject({ version: z.literal(1), installationId: appRecordId }),
    z.strictObject({ version: z.literal(1), returned: z.literal(true) }),
])

function ownerKey(hostId: string): string {
    return keyPrefix + z.uuid().parse(hostId).toLowerCase()
}

function claimedPoolError() {
    return new ProxyHostDomainError(
        'pool_app_managed',
        'This upstream pool belongs to an app. Return it to platform management first.',
    )
}

function readOwnerValue(value: unknown): string | null {
    const owner = poolControl.safeParse(value)
    if (!owner.success) throw claimedPoolError()
    return 'installationId' in owner.data ? owner.data.installationId : null
}

/** Each transfer changes this row's identity, including a return to Platform.
 * Keep it independent of the host configuration used by active certificate jobs. */
export async function readProxyHostPoolControl(
    transaction: AuthTransaction,
    hostId: string,
): Promise<{ installationId: string | null; id: string } | null> {
    const [row] = await transaction
        .select({ id: systemSettings.id, value: systemSettings.value })
        .from(systemSettings)
        .where(eq(systemSettings.key, ownerKey(hostId)))
        .limit(1)
    return row ? { id: row.id, installationId: readOwnerValue(row.value) } : null
}

/** Read the installation for authorization on the server. Callers hold the runtime lock for writes. */
export async function readProxyHostPoolOwner(
    transaction: AuthTransaction,
    hostId: string,
): Promise<string | null> {
    return (await readProxyHostPoolControl(transaction, hostId))?.installationId ?? null
}

/** Include the ownership revision on visible hosts without exposing any installation ID. */
export async function readProxyHostPoolStates(
    transaction: AuthTransaction,
    hostIds: readonly string[],
): Promise<Map<string, { poolRevision: string; poolManaged?: true }>> {
    if (hostIds.length === 0) return new Map()
    const rows = await transaction
        .select({ key: systemSettings.key, id: systemSettings.id, value: systemSettings.value })
        .from(systemSettings)
        .where(inArray(systemSettings.key, hostIds.map(ownerKey)))
    return new Map(
        rows.map(({ key, id, value }) => [
            key.slice(keyPrefix.length),
            {
                poolRevision: id,
                ...(readOwnerValue(value) !== null && { poolManaged: true as const }),
            },
        ]),
    )
}

async function recordPoolControl(
    transaction: AuthTransaction,
    hostId: string,
    control: z.infer<typeof poolControl>,
) {
    await transaction
        .insert(systemSettings)
        .values({
            key: ownerKey(hostId),
            // Bun SQL encodes the bound object. Bypass Drizzle's JSON string encoder.
            value: sql`${poolControl.parse(control)}`,
        })
        .onConflictDoUpdate({
            target: systemSettings.key,
            set: {
                id: sql`excluded.id`,
                value: sql`excluded.value`,
                updatedAt: sql`clock_timestamp()`,
            },
        })
}

/** Only delete the returned marker when the host itself is deleted under the runtime lock. */
export async function forgetProxyHostPoolControl(transaction: AuthTransaction, hostId: string) {
    await assertProxyHostPoolEditable(transaction, hostId)
    await transaction.delete(systemSettings).where(eq(systemSettings.key, ownerKey(hostId)))
}

/** Shared with install lifecycle under its installation lock. */
export async function hasProxyHostPoolDependencies(
    transaction: AuthTransaction,
    installationId: string,
): Promise<boolean> {
    const [row] = await transaction
        .select({ key: systemSettings.key })
        .from(systemSettings)
        .innerJoin(proxyHosts, eq(systemSettings.key, sql`${keyPrefix} || ${proxyHosts.id}::text`))
        .where(
            and(
                sql`starts_with(${systemSettings.key}, ${keyPrefix})`,
                sql`${systemSettings.value}->>'installationId' = ${installationId}`,
            ),
        )
        .limit(1)
    return row !== undefined
}

/** Call with the runtime lock once a pool mutation is known to affect routing. */
export async function assertProxyHostPoolEditable(
    transaction: AuthTransaction,
    hostId: string,
    installationId?: string,
): Promise<void> {
    const owner = await readProxyHostPoolOwner(transaction, hostId)
    if (owner !== null && owner !== installationId) throw claimedPoolError()
}

/** Called by the trusted editor after authorization and validation of the confirmed host revision. */
export async function claimProxyHostPool(
    transaction: AuthTransaction,
    hostId: string,
    installationId: string,
): Promise<void> {
    const [installation] = await transaction
        .select({ id: appRuntimeInstallations.id })
        .from(appRuntimeInstallations)
        .where(
            and(
                eq(appRuntimeInstallations.id, appRecordId.parse(installationId)),
                eq(appRuntimeInstallations.appId, 'rentnerproxy.load-balancer'),
            ),
        )
        .for('share')
    if (!installation) throw claimedPoolError()
    const [generation] = await transaction
        .select({ generation: appRuntimeGenerations.generation })
        .from(appRuntimeGenerations)
        .where(
            and(
                eq(appRuntimeGenerations.installationId, installationId),
                eq(appRuntimeGenerations.state, 'active'),
                gt(appRuntimeGenerations.leaseExpiresAt, sql`clock_timestamp()`),
            ),
        )
        .limit(1)
    if (!generation) throw claimedPoolError()

    await lockProxyRuntimeSettings(transaction)
    const [row] = await transaction
        .select({ pool: proxyHosts.upstreamPool })
        .from(proxyHosts)
        .where(eq(proxyHosts.id, hostId))
        .limit(1)
        .for('update')
    if (!row) throw new ProxyHostDomainError('proxy_host_not_found', 'Proxy host was not found.')
    if (!row.pool) throw new ProxyHostDomainError('invalid_input', 'Host has no upstream pool.')
    await assertDiscoveryHostEditable(transaction, hostId)
    const [appHost] = await transaction
        .select({ id: appRuntimeOwnedProxyHosts.proxyHostId })
        .from(appRuntimeOwnedProxyHosts)
        .where(eq(appRuntimeOwnedProxyHosts.proxyHostId, hostId))
        .limit(1)
    if (appHost) throw claimedPoolError()

    const owner = await readProxyHostPoolOwner(transaction, hostId)
    if (owner === installationId) return
    if (owner !== null) throw claimedPoolError()
    await recordPoolControl(transaction, hostId, { version: 1, installationId })
}

/** Called after host authorization and confirmation. A stopped app needs no lease to return it. */
export async function releaseProxyHostPool(
    transaction: AuthTransaction,
    hostId: string,
    expectedInstallationId: string,
): Promise<void> {
    await lockProxyRuntimeSettings(transaction)
    const owner = await readProxyHostPoolOwner(transaction, hostId)
    if (owner !== expectedInstallationId) throw claimedPoolError()
    await recordPoolControl(transaction, hostId, { version: 1, returned: true })
}
