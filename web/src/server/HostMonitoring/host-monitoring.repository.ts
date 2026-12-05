// oxlint-disable-next-line import/no-unassigned-import -- Keeps legacy host-monitoring data behind the server boundary.
import '@tanstack/react-start/server-only'

import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { hostCheckIncidents, hostCheckPolicies, hostDomains, proxyHosts } from '@/db/schema.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    readLegacyFeatureOwnerInTransaction,
    shareLegacyFeatureDomain,
    withSettledPlatformOwnedLegacyFeature,
} from '@/server/LegacyHandoff/ownership.server.ts'
import { cancelHostAvailabilityForHostsInTransaction } from '@/server/Notifications/host-availability.repository.ts'
import { readHostAvailabilityContextsInTransaction } from '@/server/RuntimeDiagnostics/domain-diagnostics-data.ts'
import { lockMonitoring } from './host-monitoring.storage.ts'

/**
 * Reset the monitoring state of changed hosts. The caller holds the runtime-settings lock, before
 * monitoring and notification locks. Once a handoff began the monitoring tables stay untouched,
 * while open host availability notices of the changed hosts are still cancelled.
 */
export async function invalidateHostMonitoringForHostsInTransaction(
    transaction: AuthTransaction,
    proxyHostIds: readonly string[],
    reason: 'policy_changed' | 'monitoring_disabled' = 'policy_changed',
): Promise<void> {
    if (proxyHostIds.length === 0) return
    // A begin that is only queued may still roll back; wait for it instead of skipping the reset.
    await withSettledPlatformOwnedLegacyFeature(transaction, 'monitoring', () =>
        invalidatePoliciesInTransaction(transaction, proxyHostIds, reason),
    )
    await cancelHostAvailabilityForHostsInTransaction(transaction, proxyHostIds)
}

async function invalidatePoliciesInTransaction(
    transaction: AuthTransaction,
    proxyHostIds: readonly string[],
    reason: 'policy_changed' | 'monitoring_disabled',
): Promise<void> {
    await lockMonitoring(transaction)
    const policies = await transaction
        .update(hostCheckPolicies)
        .set({
            version: sql`uuidv7()`,
            state: 'unknown',
            failureCount: 0,
            recoveryCount: 0,
            failureStartedAt: null,
            recoveryStartedAt: null,
            contextProof: null,
            contextRevision: null,
            leaseToken: null,
            leaseExpiresAt: null,
            lastCheckedAt: null,
            lastOutcome: null,
            lastCode: null,
            lastDurationMs: null,
            lastHttpStatus: null,
            nextCheckAt: sql`clock_timestamp()`,
            updatedAt: sql`clock_timestamp()`,
        })
        .where(inArray(hostCheckPolicies.proxyHostId, [...proxyHostIds]))
        .returning({ id: hostCheckPolicies.id })
    if (policies.length > 0)
        await transaction
            .update(hostCheckIncidents)
            .set({
                closedReason: reason,
                closedAt: sql`clock_timestamp()`,
                recoveryStartedAt: null,
            })
            .where(
                and(
                    inArray(
                        hostCheckIncidents.policyId,
                        policies.map((policy) => policy.id),
                    ),
                    isNull(hostCheckIncidents.closedReason),
                ),
            )
}

/**
 * Whether removing the host would delete monitoring rows of an open handoff. Its export and an abort
 * rely on those rows, so a host with a policy waits until the handoff commits or is aborted. A
 * begin, commit or abort still running is awaited under the caller's lock timeout.
 */
export async function isHostMonitoringHandoffOpenInTransaction(
    transaction: AuthTransaction,
    proxyHostId: string,
): Promise<boolean> {
    await shareLegacyFeatureDomain(transaction, 'monitoring')
    const ownership = await readLegacyFeatureOwnerInTransaction(transaction, 'monitoring')
    if (ownership.owner !== 'handoff') return false
    const [policy] = await transaction
        .select({ id: hostCheckPolicies.id })
        .from(hostCheckPolicies)
        .where(eq(hostCheckPolicies.proxyHostId, proxyHostId))
        .limit(1)
    return policy !== undefined
}

/** Clear stale archived policy state before a subsequent export. */
export async function restoreHostMonitoringAfterAbortInTransaction(
    transaction: AuthTransaction,
): Promise<void> {
    await lockMonitoring(transaction)
    const policies = await transaction.execute<{
        proxy_host_id: string
        disabled: boolean
        missing_domain: boolean
        context_proof: string | null
        context_revision: string | null
    }>(sql`
        select p.proxy_host_id, not coalesce(h.enabled, false) as disabled,
            not exists (
                select from ${hostDomains} d
                where d.proxy_host_id = p.proxy_host_id and d.domain = p.domain
            ) as missing_domain,
            p.context_proof, p.context_revision
        from ${hostCheckPolicies} p
        left join ${proxyHosts} h on h.id = p.proxy_host_id
        where p.state <> 'unknown' or p.failure_count > 0 or p.recovery_count > 0
            or p.context_proof is not null or p.lease_token is not null
            or exists (
                select from ${hostCheckIncidents} i
                where i.policy_id = p.id and i.closed_reason is null
            )`)
    const expected = policies.filter(
        (policy) => !policy.disabled && !policy.missing_domain && policy.context_proof !== null,
    )
    const contexts = await readHostAvailabilityContextsInTransaction(
        transaction,
        expected.map((policy) => policy.proxy_host_id),
    )
    const disabled = policies.filter((row) => row.disabled).map((row) => row.proxy_host_id)
    const changed = policies
        .filter((policy) => {
            if (policy.disabled) return false
            if (policy.missing_domain) return true
            if (policy.context_proof === null) return false
            const current = contexts.get(policy.proxy_host_id)
            return (
                !current ||
                current.proof !== policy.context_proof ||
                current.revision !== policy.context_revision
            )
        })
        .map((row) => row.proxy_host_id)
    if (disabled.length > 0)
        await invalidatePoliciesInTransaction(transaction, disabled, 'monitoring_disabled')
    if (changed.length > 0)
        await invalidatePoliciesInTransaction(transaction, changed, 'policy_changed')
}
