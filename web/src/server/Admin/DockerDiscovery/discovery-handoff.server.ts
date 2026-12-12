import '@tanstack/react-start/server-only'
import { APP_DOCKER_CONNECTION_ID } from '@/config/docker-discovery.config.ts'
import type { DiscoveryRegistry } from '@/lib/DockerDiscovery/Types/management.types.ts'
import { LegacyFeatureHandoffError } from '@/server/LegacyHandoff/Types/legacy-handoff.types.ts'
import type { LegacyFeatureHandoffSource } from '@/server/LegacyHandoff/Types/legacy-handoff.types.ts'
import { getStableProxyRuntimeStatus } from '@/server/Controller/proxy.server.ts'
import { lockProxyRuntimeSettings } from '@/server/ProxyRuntime/proxy-runtime-settings.ts'
import { readProxyRuntimeSnapshot } from '@/server/ProxyRuntime/proxy-runtime-data.ts'
import { compareProxyRuntimeStatus } from '@/server/ProxyRuntime/proxy-runtime-snapshot.ts'
import { discoverySyncEnabled } from './discovery-plan.ts'
import { readDiscoveryRegistry, writeDiscoveryRegistry } from './discovery-storage.server.ts'

// Each projected owner fits in 1,800 JSON bytes even if every source character needs
// escaping. Keep a part below the journal's 256 KiB envelope, including array separators.
const OWNERS_PER_PART = 128

export function discoveryBindings(registry: DiscoveryRegistry) {
    return registry.owners
        .toSorted((a, b) => a.key.localeCompare(b.key))
        .map(({ key, sourceId, hostId, state }) => ({ key, sourceId, hostId, state }))
}

/** Called under the exclusive domain lock. No endpoint, credentials or actor leave the broker. */
export const exportDiscoveryBindings: LegacyFeatureHandoffSource['export'] = async (
    transaction,
    emit,
) => {
    const registry = await readDiscoveryRegistry(transaction)
    // The global apply runs outside the discovery SQL budget. An enabled worker must
    // finish its durable receipt. Pausing mid-apply invalidates that receipt, so verify
    // the actual settled revision without reactivating the worker or writing any host.
    if (registry.runtimeStatus === 'pending') {
        if (discoverySyncEnabled(registry)) throw new LegacyFeatureHandoffError('conflict')
        await lockProxyRuntimeSettings(transaction)
        const desired = await readProxyRuntimeSnapshot(transaction)
        const runtime = await getStableProxyRuntimeStatus(AbortSignal.timeout(1_000)).catch(
            () => null,
        )
        if (compareProxyRuntimeStatus(desired.revision, runtime).state !== 'synced')
            throw new LegacyFeatureHandoffError('conflict')
    }
    const owners = discoveryBindings(registry)
    for (let offset = 0; offset < owners.length; offset += OWNERS_PER_PART) {
        const part = owners.slice(offset, offset + OWNERS_PER_PART)
        // oxlint-disable-next-line no-await-in-loop -- The encrypted journal is ordered by sequence.
        await emit(part)
    }
}

export const discoveryHandoffSource: LegacyFeatureHandoffSource = {
    domain: 'docker-discovery',
    async inspect(transaction) {
        const registry = await readDiscoveryRegistry(transaction)
        return {
            configured:
                registry.connectorRevision !== null ||
                registry.enabled ||
                registry.owners.length > 0,
            references: registry.owners.filter((owner) => owner.state !== 'detached').length,
        }
    },
    async export(transaction, emit) {
        const registry = await readDiscoveryRegistry(transaction)
        // The app verifies the digest over this ordered header followed by the owner parts.
        await emit({
            version: 1,
            connectionId: APP_DOCKER_CONNECTION_ID,
            connectorRevision: registry.connectorRevision,
            endpointHash: registry.endpointHash,
            enabled: discoverySyncEnabled(registry),
            revision: registry.revision,
            ownerCount: registry.owners.length,
        })
        await exportDiscoveryBindings(transaction, emit)
    },
    async retire(transaction) {
        // The committed journal binds this ledger to exactly one installation. Retain all
        // source reservations but never carry a user's legacy write grant into the app.
        await lockProxyRuntimeSettings(transaction)
        const registry = await readDiscoveryRegistry(transaction)
        registry.enabled = false
        registry.actorUserId = null
        registry.revision += 1
        await writeDiscoveryRegistry(transaction, registry)
    },
}
