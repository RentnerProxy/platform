import { runDetachedTask } from '@/lib/Async/runDetachedTask.ts'
import '@tanstack/react-start/server-only'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { DOCKER_DISCOVERY_MUTATION_RATE_LIMIT } from '@/config/docker-discovery.config.ts'
import {
    discoveryActionSchema,
    discoveryConnectSchema,
    discoveryInspectSchema,
} from '@/lib/DockerDiscovery/management.ts'
import type {
    DiscoveryAction,
    DiscoveryConnect,
    DiscoveryInspect,
    DiscoveryOverview,
    DiscoveryRegistry,
} from '@/lib/DockerDiscovery/Types/management.types.ts'
import type { AppUiPlatformBinding } from '@/lib/AppUi/contract.ts'
import { requirePermissionService } from '@/server/Auth/Access/authorization.service.ts'
import { requirePermissionInTransaction } from '@/server/Auth/Access/rbac.service.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import { consumeRateLimit } from '@/server/Valkey/rate-limiter.service.ts'
import { dockerDiscoveryController } from '@/server/Controller/docker-discovery.server.ts'
import {
    appendAuditEventInTransactionService,
    recordAuditEventBestEffortService,
} from '@/server/Audit/audit.service.ts'
import { readDiscoveryRegistry, writeDiscoveryRegistry } from './discovery-storage.server.ts'
import {
    lockDiscoveryManagement,
    readDiscoveryOwner,
    readDiscoveryProvider,
} from './discovery-ownership.server.ts'
import {
    createDiscoveryPlan,
    discoveryEndpointHash,
    discoverySourceKey,
    discoverySyncEnabled,
} from './discovery-plan.ts'
import { readDiscoveryInventory } from './discovery-inventory.server.ts'
import { DockerDiscoveryError } from './docker-discovery.errors.ts'
import { requireDiscoveryReconcilePermissions } from './discovery-reconcile.server.ts'
import { dockerDiscoveryWorker } from './discovery-worker.ts'

async function authorize(manage = false) {
    const actor = await requirePermissionService(PERMISSIONS.DOCKER_DISCOVERY_VIEW)
    await requirePermissionService(PERMISSIONS.PROXY_HOSTS_VIEW)
    if (manage) {
        await requirePermissionService(PERMISSIONS.DOCKER_DISCOVERY_MANAGE)
        await consumeRateLimit({ ...DOCKER_DISCOVERY_MUTATION_RATE_LIMIT, identifier: actor.id })
    }
    return actor
}
async function auditMutationFailure<T>(
    actorUserId: string,
    operation: () => Promise<T>,
): Promise<T> {
    try {
        return await operation()
    } catch (error) {
        await recordAuditEventBestEffortService({
            actorUserId,
            actorKind: 'user',
            action: 'update',
            resource: 'security-settings',
            targetId: null,
            result: 'failure',
            metadata: { changedFields: ['dockerDiscovery'] },
        })
        throw error
    }
}
function overviewManagement(
    registry: DiscoveryRegistry,
    ownership: NonNullable<DiscoveryOverview['management']['ownership']>,
    active: boolean,
    canConfigure: boolean,
): DiscoveryOverview['management'] {
    return {
        version: registry.version,
        revision: registry.revision,
        ownership,
        canConfigure,
        enabled: active && discoverySyncEnabled(registry),
        synchronizationRequested: ownership !== 'handoff' && registry.enabled,
        connectorRevision: registry.connectorRevision,
        runtimeStatus: registry.runtimeStatus,
        error: registry.error,
    }
}
/** Returns candidate plans, never secrets, host private configuration or the delegated actor. */
export async function getDiscoveryOverviewService(
    appPage?: AppUiPlatformBinding,
): Promise<DiscoveryOverview> {
    await authorize()
    const snapshot = await dockerDiscoveryController.status().catch(() => null)
    return getAuthDatabase().transaction(
        async (transaction) => {
            const owner = await readDiscoveryOwner(transaction)
            const provider =
                owner.owner === 'app'
                    ? await readDiscoveryProvider(transaction, owner.installationId)
                    : null
            const active = owner.owner === 'platform' || provider !== null
            const canConfigure =
                owner.owner === 'platform' ||
                (provider !== null &&
                    provider.identity.installationId === appPage?.installationId &&
                    provider.identity.generation === appPage.generation)
            const registry = await readDiscoveryRegistry(transaction)
            const plan = createDiscoveryPlan(
                snapshot,
                registry,
                await readDiscoveryInventory(transaction, snapshot),
            )
            return {
                snapshot,
                management: overviewManagement(registry, owner.owner, active, canConfigure),
                rows: plan.rows,
                previewToken: plan.previewToken,
                changes: {
                    create: plan.changes.filter((change) => !change.host).length,
                    update: plan.changes.filter((change) => change.host !== null).length,
                },
            }
        },
        { isolationLevel: 'repeatable read' },
    )
}
export async function inspectDiscoveryService(
    input: DiscoveryInspect,
    appPage?: AppUiPlatformBinding,
) {
    const actor = await authorize(true)
    const parsed = discoveryInspectSchema.safeParse(input)
    if (!parsed.success) throw new DockerDiscoveryError('invalid_input')
    await getAuthDatabase().transaction(async (transaction) => {
        if (!(await lockDiscoveryManagement(transaction, appPage)))
            throw new DockerDiscoveryError('conflict')
        await requirePermissionInTransaction(
            transaction,
            actor.id,
            PERMISSIONS.DOCKER_DISCOVERY_MANAGE,
        )
    })
    // This connectivity test cannot change the approved endpoint. Release every SQL lock
    // before waiting for a potentially slow or unreachable daemon.
    return dockerDiscoveryController.inspect({ ...parsed.data, actorUserId: actor.id })
}
/** Connection saves pause host synchronization, so changing endpoints always requires a new review. */
export async function connectDiscoveryService(
    input: DiscoveryConnect,
    appPage?: AppUiPlatformBinding,
) {
    const actor = await authorize(true)
    const parsed = discoveryConnectSchema.safeParse(input)
    if (!parsed.success) throw new DockerDiscoveryError('invalid_input')
    return auditMutationFailure(actor.id, () =>
        getAuthDatabase().transaction(async (transaction) => {
            if (!(await lockDiscoveryManagement(transaction, appPage)))
                throw new DockerDiscoveryError('conflict')
            await requirePermissionInTransaction(
                transaction,
                actor.id,
                PERMISSIONS.DOCKER_DISCOVERY_MANAGE,
            )
            const registry = await readDiscoveryRegistry(transaction)
            if (registry.revision !== parsed.data.expectedRevision)
                throw new DockerDiscoveryError('conflict')
            const saved = await dockerDiscoveryController.save({
                expectedRevision: parsed.data.connectorRevision,
                actorUserId: actor.id,
                configuration: { enabled: true, endpoint: parsed.data.endpoint },
                acknowledgeRestore: parsed.data.acknowledgeRestore,
            })
            registry.enabled = false
            registry.actorUserId = null
            registry.connectorRevision = saved.configuration.revision
            registry.endpointHash = discoveryEndpointHash(parsed.data.endpoint)
            registry.error = null
            registry.results = []
            registry.revision += 1
            await writeDiscoveryRegistry(transaction, registry)
            await appendAuditEventInTransactionService(transaction, {
                actorUserId: actor.id,
                actorKind: 'user',
                action: 'update',
                resource: 'security-settings',
                targetId: null,
                result: 'success',
                metadata: { changedFields: ['dockerDiscovery'] },
            })
            return { revision: registry.revision }
        }),
    )
}
/** Revision-checked activation/detachment; management acknowledgments contain no source metadata. */
export async function changeDiscoveryService(
    input: DiscoveryAction,
    appPage?: AppUiPlatformBinding,
) {
    const actor = await authorize(true)
    const parsed = discoveryActionSchema.safeParse(input)
    if (!parsed.success) throw new DockerDiscoveryError('invalid_input')
    const { action } = parsed.data
    const safetyAction = action === 'disable' || action === 'detach' || action === 'disconnect'
    const acknowledgment = await auditMutationFailure(actor.id, () =>
        getAuthDatabase().transaction(async (transaction) => {
            if (!(await lockDiscoveryManagement(transaction, appPage, safetyAction)))
                throw new DockerDiscoveryError('conflict')
            await requirePermissionInTransaction(
                transaction,
                actor.id,
                PERMISSIONS.DOCKER_DISCOVERY_MANAGE,
            )
            const registry = await readDiscoveryRegistry(transaction)
            if (registry.revision !== parsed.data.expectedRevision)
                throw new DockerDiscoveryError('conflict')
            switch (parsed.data.action) {
                case 'bind_socket':
                case 'enable': {
                    await requireDiscoveryReconcilePermissions(transaction, actor.id)
                    const snapshot = await dockerDiscoveryController.status()
                    if (
                        snapshot.status !== 'ready' ||
                        snapshot.stale ||
                        snapshot.error ||
                        !snapshot.configuration.settings.endpoint ||
                        !snapshot.configuration.settings.enabled
                    )
                        throw new DockerDiscoveryError('endpoint_unavailable')
                    const plan = createDiscoveryPlan(
                        snapshot,
                        registry,
                        await readDiscoveryInventory(transaction, snapshot),
                    )
                    if (plan.previewToken !== parsed.data.previewToken)
                        throw new DockerDiscoveryError('conflict')
                    if (parsed.data.action === 'bind_socket') {
                        const endpoint = snapshot.configuration.settings.endpoint
                        const row = plan.rows.find((entry) => entry.key === parsed.data.key)
                        const owner = registry.owners.find((entry) => entry.key === parsed.data.key)
                        if (
                            !row?.socketBinding ||
                            !owner ||
                            !endpoint.startsWith('unix:') ||
                            !row.containerId ||
                            owner.hostId !== row.hostId ||
                            owner.sourceId !== row.sourceId ||
                            owner.state === 'detached'
                        )
                            throw new DockerDiscoveryError('conflict')
                        // Record the reviewed association only. Resuming host writes requires
                        // another preview against the new binding and a fresh actor grant.
                        const newKey = discoverySourceKey(endpoint, owner.sourceId)
                        registry.results = registry.results.filter(
                            (entry) => entry.key !== owner.key && entry.key !== newKey,
                        )
                        owner.key = newKey
                        owner.containerId = row.containerId
                        owner.error = null
                        registry.endpointHash = discoveryEndpointHash(endpoint)
                        registry.enabled = false
                        registry.actorUserId = null
                        registry.error = null
                        break
                    }
                    registry.enabled = true
                    registry.actorUserId = actor.id
                    registry.connectorRevision = snapshot.configuration.revision
                    registry.endpointHash = discoveryEndpointHash(
                        snapshot.configuration.settings.endpoint,
                    )
                    registry.error = null
                    break
                }
                case 'disable':
                    registry.enabled = false
                    registry.actorUserId = null
                    registry.error = null
                    break
                case 'disconnect': {
                    const snapshot = await dockerDiscoveryController.status()
                    const saved = await dockerDiscoveryController.save({
                        expectedRevision: snapshot.configuration.revision,
                        actorUserId: actor.id,
                        configuration: { ...snapshot.configuration.settings, enabled: false },
                        acknowledgeRestore: false,
                    })
                    registry.enabled = false
                    registry.actorUserId = null
                    registry.connectorRevision = saved.configuration.revision
                    registry.error = null
                    break
                }
                case 'detach': {
                    await requirePermissionInTransaction(
                        transaction,
                        actor.id,
                        PERMISSIONS.PROXY_HOSTS_UPDATE,
                    )
                    const owner = registry.owners.find(
                        (entry) => entry.key === parsed.data.key && entry.state !== 'detached',
                    )
                    if (!owner) throw new DockerDiscoveryError('conflict')
                    owner.state = 'detached'
                    owner.error = null
                    registry.results = registry.results.filter((entry) => entry.key !== owner.key)
                    break
                }
                case 'retry': {
                    if (discoverySyncEnabled(registry))
                        await requireDiscoveryReconcilePermissions(transaction, actor.id)
                    const snapshot = await dockerDiscoveryController.status()
                    if (!snapshot.configuration.settings.enabled)
                        throw new DockerDiscoveryError('invalid_input')
                    const saved = await dockerDiscoveryController.save({
                        expectedRevision: snapshot.configuration.revision,
                        actorUserId: actor.id,
                        configuration: snapshot.configuration.settings,
                        acknowledgeRestore: false,
                    })
                    registry.connectorRevision = saved.configuration.revision
                    registry.error = null
                    break
                }
            }
            registry.revision += 1
            await writeDiscoveryRegistry(transaction, registry)
            await appendAuditEventInTransactionService(transaction, {
                actorUserId: actor.id,
                actorKind: 'user',
                action: 'update',
                resource: 'security-settings',
                targetId: null,
                result: 'success',
                metadata: { changedFields: ['dockerDiscovery'] },
            })
            return { revision: registry.revision }
        }),
    )
    runDetachedTask(
        () => dockerDiscoveryWorker.trigger(),
        () => console.error('[docker-discovery] Background operation failed'),
    )
    return acknowledgment
}
