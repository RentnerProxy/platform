import '@tanstack/react-start/server-only'
import { z } from 'zod'
import { APP_DOCKER_CONNECTION_ID } from '@/config/docker-discovery.config.ts'
import { PROXY_LIVE_TOPICS } from '@/config/realtime.config.ts'
import { discoveryBindings } from '@/server/Admin/DockerDiscovery/discovery-handoff.server.ts'
import { readDiscoveryInventory } from '@/server/Admin/DockerDiscovery/discovery-inventory.server.ts'
import {
    discoveryEndpointHash,
    discoveryHash,
    discoveryPreviewToken,
    discoverySourceKey,
    discoverySyncEnabled,
} from '@/server/Admin/DockerDiscovery/discovery-plan.ts'
import {
    acknowledgeDiscoveryApply,
    prepareDiscoveryCycle,
    reconcileDiscoveryInTransaction,
} from '@/server/Admin/DockerDiscovery/discovery-reconcile.server.ts'
import { readDiscoveryRegistry } from '@/server/Admin/DockerDiscovery/discovery-storage.server.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import { dockerDiscoveryController } from '@/server/Controller/docker-discovery.server.ts'
import {
    readLegacyFeatureOwnerInTransaction,
    shareLegacyFeatureDomain,
} from '@/server/LegacyHandoff/ownership.server.ts'
import { lockProxyRuntimeSettings } from '@/server/ProxyRuntime/proxy-runtime-settings.ts'
import { reconcileProxyConfigurationService } from '@/server/ProxyRuntime/proxy-runtime.service.ts'
import { publishApplicationChange } from '@/server/WebSockets/applicationChanges.ts'
import { markDiscoveryReconciliation } from '@/server/WebSockets/committedChanges.ts'
import { requireDiscoveryService } from './discovery-authority.server.ts'
import { appRpcLimits } from './contract.ts'
import { AppRuntimeProblem } from './problem.ts'
import { lockAppRuntimeActor, lockAppRuntimeUserPolicy } from './authority.server.ts'
import { AppRuntimeAuthorityError, type AppRuntimeCredentials } from './Types/authority.types.ts'

const hash = z.string().regex(/^[a-f0-9]{64}$/u)
export const discoverySelection = z.strictObject({
    revision: z.number().int().min(0).max(4_294_967_295),
    previewToken: hash,
    keys: z
        .array(hash)
        .max(16)
        .refine((keys) => new Set(keys).size === keys.length),
})

/** Hold the installation lock before the domain and runtime locks, including on receipt retry. */
async function admit(
    transaction: AuthTransaction,
    credentials: AppRuntimeCredentials,
    write: boolean,
) {
    const principal = await requireDiscoveryService(transaction, credentials)
    await shareLegacyFeatureDomain(transaction, 'docker-discovery')
    const owner = await readLegacyFeatureOwnerInTransaction(transaction, 'docker-discovery')
    if (owner.owner !== 'app' || owner.installationId !== principal.identity.installationId)
        throw new AppRuntimeAuthorityError('forbidden')
    if (write) {
        await lockProxyRuntimeSettings(transaction)
        markDiscoveryReconciliation(transaction)
    }
    return {
        digest: owner.digest,
        assertLive() {
            if (principal.expiresAt.getTime() <= Date.now())
                throw new AppRuntimeAuthorityError('unauthorized')
        },
        token(previewToken: string) {
            return discoveryHash([
                owner.digest,
                principal.identity.generation,
                principal.authorizationEpoch.toString(),
                previewToken,
            ])
        },
    }
}

async function observation(
    transaction: AuthTransaction,
    signal: AbortSignal,
    includeFacts = false,
) {
    const registry = await readDiscoveryRegistry(transaction)
    if (!discoverySyncEnabled(registry) || !registry.actorUserId) return null
    const scan = includeFacts ? await dockerDiscoveryController.watch(null, signal) : null
    const snapshot = scan ? scan.snapshot : await dockerDiscoveryController.status(signal)
    if (!snapshot) throw new AppRuntimeAuthorityError('conflict')
    const endpoint = snapshot.configuration.settings.endpoint
    if (
        !endpoint ||
        !snapshot.configuration.settings.enabled ||
        snapshot.stale ||
        snapshot.error ||
        snapshot.status !== 'ready' ||
        snapshot.configuration.revision !== registry.connectorRevision ||
        discoveryEndpointHash(endpoint) !== registry.endpointHash
    )
        return null
    if (!scan) return { registry, snapshot, endpoint, facts: null, cursor: null }

    // Both replies describe the same complete in-memory scan. Never mix a new
    // connector, a stale inventory or an observation from a previous controller.
    const { cursor, configuration, facts } = await dockerDiscoveryController.observations(signal)
    if (
        cursor.runtimeId !== scan.cursor.runtimeId ||
        cursor.generation !== scan.cursor.generation ||
        configuration.revision !== snapshot.configuration.revision ||
        !configuration.settings.enabled ||
        configuration.settings.endpoint !== endpoint ||
        facts.length !== snapshot.candidates.length ||
        facts.some((fact, index) => fact.containerId !== snapshot.candidates[index]?.containerId)
    )
        throw new AppRuntimeAuthorityError('conflict')
    return { registry, snapshot, endpoint, facts, cursor }
}

type Observation = NonNullable<Awaited<ReturnType<typeof observation>>>

function scanToken(current: Observation, previewToken: string) {
    return discoveryHash(['scan-v2', current.cursor, current.facts, previewToken])
}

/** The app determines source eligibility from observations. Only the write path plans mutations. */
export async function discoveryScanInTransaction(
    transaction: AuthTransaction,
    credentials: AppRuntimeCredentials,
    signal: AbortSignal,
    view: 'scan' | 'bindings' = 'scan',
) {
    const authority = await admit(transaction, credentials, false)
    const current = await observation(transaction, signal, true)
    authority.assertLive()
    if (!current) {
        if (view === 'bindings') throw new AppRuntimeAuthorityError('conflict')
        return { state: 'paused', digest: authority.digest }
    }
    const { registry, snapshot, endpoint, facts } = current
    const inventory = await readDiscoveryInventory(transaction, snapshot)
    const preview = discoveryPreviewToken(snapshot, registry, inventory)
    const ledger = {
        version: 2,
        previewToken: authority.token(scanToken(current, preview)),
        bindings: discoveryBindings(registry),
    }
    const scan = {
        ...ledger,
        state: 'active',
        digest: authority.digest,
        connectionId: APP_DOCKER_CONNECTION_ID,
        connectorRevision: snapshot.configuration.revision,
        endpointHash: registry.endpointHash,
        endpointKind: endpoint.startsWith('unix:') ? 'unix' : 'origin',
        revision: registry.revision,
        facts,
        pending: registry.runtimeStatus === 'pending' || registry.error !== null,
    }
    // Both parts are complete and independently authorized. A change between requests
    // invalidates their common token. Truncation could hide an owner or a collision.
    const response =
        view === 'bindings'
            ? ledger
            : Buffer.byteLength(JSON.stringify(scan)) <= appRpcLimits.jsonBytes
              ? scan
              : { ...scan, bindings: 'separate' }
    if (response !== scan && Buffer.byteLength(JSON.stringify(response)) > appRpcLimits.jsonBytes)
        throw new AppRuntimeProblem(413, 'payloadTooLarge', 'Discovery scan exceeds the API limit.')
    authority.assertLive()
    return response
}

/** Rehydrate the installation's complete binding ledger and only the eligible source identities. */
export async function discoveryPlanInTransaction(
    transaction: AuthTransaction,
    credentials: AppRuntimeCredentials,
    signal: AbortSignal,
    view: 'plan' | 'observations' = 'plan',
) {
    const authority = await admit(transaction, credentials, false)
    const current = await observation(transaction, signal, view === 'observations')
    authority.assertLive()
    if (!current) return { state: 'paused', digest: authority.digest }
    const { registry, snapshot, endpoint } = current
    const { plan, pending } = await prepareDiscoveryCycle(transaction, registry, snapshot)
    authority.assertLive()
    const binding = {
        state: 'active' as const,
        digest: authority.digest,
        connectionId: APP_DOCKER_CONNECTION_ID,
        connectorRevision: snapshot.configuration.revision,
        endpointHash: registry.endpointHash,
        revision: registry.revision,
        previewToken: authority.token(plan.previewToken),
    }
    if (current.facts) {
        // Tuples give both languages a single byte representation, independent of
        // object field order. The provider cannot choose references or host fields.
        const candidateDigest = discoveryHash(
            snapshot.candidates.map(({ containerId, sourceId, domains, target, issues }) => [
                containerId,
                sourceId,
                domains,
                target && [target.scheme, target.address, target.port, target.network],
                issues,
            ]),
        )
        return { ...binding, version: 1, candidateDigest, facts: current.facts }
    }
    return {
        ...binding,
        endpointKind: endpoint.startsWith('unix:') ? 'unix' : 'origin',
        bindings: discoveryBindings(registry),
        candidates: plan.changes.map(({ key, candidate, host }) => ({
            key,
            sourceId: candidate.sourceId,
            hostId: host?.id ?? null,
        })),
        pending,
    }
}

/** A provider may select a bounded sequence of sources. Every host field comes from a new plan. */
export async function applyDiscoverySelection(
    credentials: AppRuntimeCredentials,
    selection: z.infer<typeof discoverySelection>,
    signal: AbortSignal,
    transact: <T>(
        deadline: AbortSignal,
        run: (transaction: AuthTransaction) => Promise<T>,
    ) => Promise<T>,
    view: 'plan' | 'scan' = 'plan',
) {
    const result = await transact(signal, async (transaction) => {
        // Keep user/role changes out of the whole admitted batch, in the same order as
        // delegated app calls. A simultaneous re-approval must start with another plan.
        await lockAppRuntimeUserPolicy(transaction)
        const { actorUserId } = await readDiscoveryRegistry(transaction)
        if (actorUserId) await lockAppRuntimeActor(transaction, actorUserId)
        const authority = await admit(transaction, credentials, true)
        const current = await observation(transaction, signal, view === 'scan')
        if (
            !current ||
            current.registry.actorUserId !== actorUserId ||
            selection.revision !== current.registry.revision
        )
            throw new AppRuntimeAuthorityError('conflict')
        const { registry, snapshot } = current
        const progress = { afterKey: null, attempted: 0 }
        const changePositions: number[] = []
        await reconcileDiscoveryInTransaction(
            transaction,
            registry,
            snapshot,
            progress,
            ({ plan, pending }) => {
                const preview =
                    view === 'scan' ? scanToken(current, plan.previewToken) : plan.previewToken
                if (
                    authority.token(preview) !== selection.previewToken ||
                    (view === 'plan' && !selection.keys.length && !pending)
                )
                    throw new AppRuntimeAuthorityError('conflict')
                const allowed = new Map(plan.changes.map((change) => [change.key, change]))
                // A v2 selection may include an unchanged or protected source. It may never
                // reference an arbitrary key or override the authorized host fields.
                const observed =
                    view === 'scan'
                        ? new Set(
                              snapshot.candidates.flatMap(({ sourceId }) =>
                                  sourceId ? [discoverySourceKey(current.endpoint, sourceId)] : [],
                              ),
                          )
                        : null
                return selection.keys.flatMap((key, index) => {
                    if (observed && !observed.has(key))
                        throw new AppRuntimeAuthorityError('conflict')
                    const change = allowed.get(key)
                    if (!change && observed) return []
                    if (!change) throw new AppRuntimeAuthorityError('conflict')
                    changePositions.push(index)
                    return [change]
                })
            },
        )
        // A new scan can arrive while a batch waits on a host lock. Roll back the entire
        // transaction if the controller no longer stands behind the selected observations.
        if (view === 'scan' && (progress.attempted || registry.revision !== selection.revision)) {
            const latest = await dockerDiscoveryController.watch(null, signal)
            if (
                discoveryHash(latest.cursor) !== discoveryHash(current.cursor) ||
                discoveryHash(latest.snapshot) !== discoveryHash(snapshot)
            )
                throw new AppRuntimeAuthorityError('conflict')
        } else if (
            progress.attempted &&
            discoveryHash(await dockerDiscoveryController.status(signal)) !==
                discoveryHash(snapshot)
        )
            throw new AppRuntimeAuthorityError('conflict')
        authority.assertLive()
        return {
            // Count the examined prefix, including no-ops before the next unattempted write.
            attempted:
                view === 'scan'
                    ? (changePositions[progress.attempted] ?? selection.keys.length)
                    : progress.attempted,
            revision: registry.revision,
            pending: registry.runtimeStatus === 'pending',
            denied: registry.error === 'authorization_required',
        }
    })
    // Rejected references and lost permissions can change the registry without a proxy
    // apply. Failure audits do not themselves invalidate an open Discovery view.
    if (result.revision !== selection.revision && (result.denied || !result.pending))
        publishApplicationChange(['docker-discovery', 'audit-logs'])
    if (result.denied) throw new AppRuntimeAuthorityError('forbidden')
    if (!result.pending) return { attempted: result.attempted, pending: false }
    // Applying a saved desired state requires no SQL lock. A lost reply leaves a durable
    // pending receipt that a later generation can settle without creating a second host.
    const applied = (await reconcileProxyConfigurationService()) === 'applied'
    if (applied) {
        // The global proxy apply can outlast the gateway request or its client. Give only
        // the fenced receipt its own budget after the host transaction committed.
        await transact(AbortSignal.timeout(5_000), async (transaction) => {
            const authority = await admit(transaction, credentials, true)
            await acknowledgeDiscoveryApply(transaction, result.revision)
            authority.assertLive()
        })
    }
    publishApplicationChange([
        ...PROXY_LIVE_TOPICS,
        'docker-discovery',
        'forward-auth',
        'audit-logs',
    ])
    return { attempted: result.attempted, pending: !applied }
}
