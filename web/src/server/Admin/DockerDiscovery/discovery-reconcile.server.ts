import '@tanstack/react-start/server-only'
import { ZodError } from 'zod'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { DOCKER_DISCOVERY_RECONCILE_PERMISSIONS } from '@/config/docker-discovery.config.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import type { DiscoveryRegistry } from '@/lib/DockerDiscovery/Types/management.types.ts'
import type { DockerDiscoverySnapshot } from '@/lib/DockerDiscovery/Types/docker-discovery.types.ts'
import { requirePermissionInTransaction } from '@/server/Auth/Access/rbac.service.ts'
import { AuthDomainError } from '@/server/Auth/Core/errors.server.ts'
import {
    createProxyHostInTransaction,
    updateProxyHostInTransaction,
} from '@/server/Admin/ProxyHostManagement/proxy-hosts.mutations.server.ts'
import { ProxyHostDomainError } from '@/server/Admin/ProxyHostManagement/proxy-hosts.errors.ts'
import { CertificateDomainError } from '@/server/Admin/CertificateManagement/certificates.errors.ts'
import {
    createDiscoveryPlan,
    discoveryEndpointHash,
    discoveryHash,
    discoverySourceKey,
    discoverySyncEnabled,
} from './discovery-plan.ts'
import type { DiscoveryPlan } from './Types/discovery-plan.types.ts'
import { runDiscoveryBatch } from './discovery-batch.ts'
import { readDiscoveryInventory } from './discovery-inventory.server.ts'
import { readDiscoveryRegistry, writeDiscoveryRegistry } from './discovery-storage.server.ts'
import { appendAuditEventInTransactionService } from '@/server/Audit/audit.service.ts'
import { readProxyRuntimeSnapshot } from '@/server/ProxyRuntime/proxy-runtime-data.ts'
import { ProxyRuntimeSnapshotError } from '@/server/ProxyRuntime/proxy-runtime-snapshot.ts'
import { lockMonitoring } from '@/server/HostMonitoring/host-monitoring.storage.ts'
import { shareLegacyFeatureDomain } from '@/server/LegacyHandoff/ownership.server.ts'
import {
    lockNotificationConfiguration,
    lockNotificationRuntime,
} from '@/server/Notifications/notification-storage.ts'

/** Revalidates the delegated actor's complete host-management grant in the write transaction. */
export async function requireDiscoveryReconcilePermissions(
    transaction: AuthTransaction,
    actorId: string,
): Promise<void> {
    const actor = await requirePermissionInTransaction(
        transaction,
        actorId,
        PERMISSIONS.DOCKER_DISCOVERY_MANAGE,
    )
    if (
        !DOCKER_DISCOVERY_RECONCILE_PERMISSIONS.every((permission) =>
            actor.permissions.includes(permission),
        )
    )
        throw new AuthDomainError(
            'permission_denied',
            'Discovery reconciliation permission is required.',
        )
}

/** Recompute the validated changes and registry maintenance from one controller view. */
export async function prepareDiscoveryCycle(
    transaction: AuthTransaction,
    registry: DiscoveryRegistry,
    snapshot: DockerDiscoverySnapshot,
) {
    const inventory = await readDiscoveryInventory(transaction, snapshot)
    const plan = createDiscoveryPlan(snapshot, registry, inventory)
    const endpoint = snapshot.configuration.settings.endpoint!
    const present = new Set(
        snapshot.candidates.map((candidate) =>
            discoverySourceKey(
                endpoint,
                candidate.sourceId ?? `container:${candidate.containerId}`,
            ),
        ),
    )
    const settled = new Set(plan.settled)
    const previous = new Map(
        registry.results
            .filter((result) => present.has(result.key) && !settled.has(result.key))
            .map((result) => [result.key, result]),
    )
    for (const candidate of snapshot.candidates) {
        const rejection = inventory.rejections?.[candidate.containerId]
        if (rejection) {
            const key = discoverySourceKey(
                endpoint,
                candidate.sourceId ?? `container:${candidate.containerId}`,
            )
            previous.set(key, { key, error: rejection })
        }
    }
    const owners = registry.owners.map((owner) => ({ ...owner }))
    for (const owner of owners) {
        if (
            owner.state === 'detached' ||
            owner.key !== discoverySourceKey(endpoint, owner.sourceId)
        )
            continue
        const row = plan.rows.find((entry) => entry.key === owner.key)
        if (row?.state === 'orphaned') owner.state = 'orphaned'
        else if (row && row.state !== 'unavailable') {
            owner.state = 'managed'
            if (row.containerId) owner.containerId = row.containerId
        }
    }
    const results = [...previous.values()].toSorted((a, b) => a.key.localeCompare(b.key))
    const pending =
        registry.runtimeStatus === 'pending' ||
        registry.error !== null ||
        discoveryHash([owners, results]) !== discoveryHash([registry.owners, registry.results])
    return { plan, owners, results, pending }
}

/** Synchronizes eligible sources; absent/stopped/unavailable sources never delete or disable hosts. */
export async function reconcileDiscoveryInTransaction(
    transaction: AuthTransaction,
    registry: DiscoveryRegistry,
    snapshot: DockerDiscoverySnapshot | null,
    progress: { afterKey: string | null; attempted?: number; total?: number } = { afterKey: null },
    select?: (cycle: Awaited<ReturnType<typeof prepareDiscoveryCycle>>) => DiscoveryPlan['changes'],
) {
    if (
        !discoverySyncEnabled(registry) ||
        !registry.actorUserId ||
        snapshot?.status !== 'ready' ||
        snapshot.stale ||
        snapshot.error ||
        snapshot.configuration.revision !== registry.connectorRevision ||
        !snapshot.configuration.settings.enabled ||
        !snapshot.configuration.settings.endpoint ||
        registry.endpointHash !== discoveryEndpointHash(snapshot.configuration.settings.endpoint)
    )
        return false
    const before = discoveryHash(registry)
    const actorId = registry.actorUserId
    try {
        await requireDiscoveryReconcilePermissions(transaction, actorId)
    } catch (error) {
        if (!(error instanceof AuthDomainError)) throw error
        registry.error = 'authorization_required'
        if (before !== discoveryHash(registry)) {
            registry.revision += 1
            await writeDiscoveryRegistry(transaction, registry)
        }
        return false
    }
    const cycle = await prepareDiscoveryCycle(transaction, registry, snapshot)
    const changes = select ? select(cycle) : cycle.plan.changes
    registry.error = null
    for (const [index, owner] of registry.owners.entries())
        Object.assign(owner, cycle.owners[index])
    if (changes.length > 0) {
        // Savepoints retain earlier candidates' audit locks. Acquire every later
        // monitoring/notification lock first, under the caller's runtime-settings lock.
        if (changes.some((change) => change.host)) {
            // Host invalidation waits for a running monitoring handoff; take that lock first.
            await shareLegacyFeatureDomain(transaction, 'monitoring')
            await lockMonitoring(transaction)
        }
        await lockNotificationConfiguration(transaction)
        await lockNotificationRuntime(transaction)
    }
    let changedHosts = false
    const batch = await runDiscoveryBatch(
        changes,
        cycle.results,
        select ? undefined : progress.afterKey,
        async (change) => {
            if (!change.candidate.sourceId) return 'reconcile_failed'
            if (!change.host && registry.owners.length >= 1024) {
                return 'owner_limit'
            }
            try {
                const host = await transaction.transaction(async (savepoint) => {
                    const saved = change.host
                        ? await updateProxyHostInTransaction(
                              savepoint,
                              actorId,
                              { ...change.input, proxyHostId: change.host.id },
                              change.key,
                          )
                        : await createProxyHostInTransaction(savepoint, actorId, change.input)
                    // Validate the combined typed Desired State before committing this candidate.
                    // Capacity, policy and TLS errors cannot strand the whole saved configuration.
                    await readProxyRuntimeSnapshot(savepoint)
                    return saved
                })
                const owner = registry.owners.find((entry) => entry.key === change.key)
                if (owner)
                    Object.assign(owner, {
                        containerId: change.candidate.containerId,
                        domains: [...host.domains],
                        state: 'managed',
                        error: null,
                    })
                else
                    registry.owners.push({
                        key: change.key,
                        sourceId: change.candidate.sourceId,
                        hostId: host.id,
                        containerId: change.candidate.containerId,
                        domains: [...host.domains],
                        state: 'managed',
                        error: null,
                    })
                changedHosts = true
                return null
            } catch (error) {
                // Unexpected storage failures roll back the complete outer transaction.
                const code =
                    error instanceof AuthDomainError
                        ? 'authorization_required'
                        : error instanceof CertificateDomainError
                          ? 'reference_invalid'
                          : error instanceof ProxyHostDomainError ||
                              error instanceof ProxyRuntimeSnapshotError ||
                              error instanceof ZodError
                            ? 'reconcile_failed'
                            : null
                if (!code) throw error
                return code
            }
        },
    )
    progress.afterKey = batch.afterKey
    progress.attempted = batch.attempted
    progress.total = changes.length
    registry.results = batch.results
    if (changedHosts) registry.runtimeStatus = 'pending'
    if (before !== discoveryHash(registry)) {
        registry.revision += 1
        await writeDiscoveryRegistry(transaction, registry)
        await appendAuditEventInTransactionService(transaction, {
            actorUserId: actorId,
            actorKind: 'user',
            action: 'update',
            resource: 'security-settings',
            targetId: null,
            result: registry.results.length ? 'failure' : 'success',
            metadata: { changedFields: ['dockerDiscovery'] },
        })
    }
    return changedHosts
}

/** Caller holds the domain authority and settings locks, after the external apply. */
export async function acknowledgeDiscoveryApply(transaction: AuthTransaction, revision: number) {
    const registry = await readDiscoveryRegistry(transaction)
    if (
        registry.revision !== revision ||
        !discoverySyncEnabled(registry) ||
        registry.runtimeStatus !== 'pending'
    )
        return
    registry.runtimeStatus = 'applied'
    registry.revision += 1
    await writeDiscoveryRegistry(transaction, registry)
    await appendAuditEventInTransactionService(transaction, {
        actorUserId: registry.actorUserId,
        actorKind: 'user',
        action: 'apply',
        resource: 'proxy-runtime',
        targetId: null,
        result: 'success',
        metadata: { runtimeStatus: 'applied' },
    })
}
