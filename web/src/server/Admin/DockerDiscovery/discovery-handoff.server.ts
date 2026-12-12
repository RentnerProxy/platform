import '@tanstack/react-start/server-only'
import { LegacyFeatureHandoffError } from '@/server/LegacyHandoff/Types/legacy-handoff.types.ts'
import type { LegacyFeatureHandoffSource } from '@/server/LegacyHandoff/Types/legacy-handoff.types.ts'
import { getStableProxyRuntimeStatus } from '@/server/Controller/proxy.server.ts'
import { lockProxyRuntimeSettings } from '@/server/ProxyRuntime/proxy-runtime-settings.ts'
import { readProxyRuntimeSnapshot } from '@/server/ProxyRuntime/proxy-runtime-data.ts'
import { compareProxyRuntimeStatus } from '@/server/ProxyRuntime/proxy-runtime-snapshot.ts'
import { discoverySyncEnabled } from './discovery-plan.ts'
import { readDiscoveryRegistry } from './discovery-storage.server.ts'

// Each projected owner fits in 1,800 JSON bytes even if every source character needs
// escaping. Keep a part below the journal's 256 KiB envelope, including array separators.
const OWNERS_PER_PART = 128

/**
 * Ownership portion of the future Docker handoff, called under the exclusive domain lock.
 * The controller still owns connection settings. Do not register a provider or retire
 * platform state until the app also supports connection and resource adoption.
 */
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
    const owners = registry.owners.toSorted((a, b) => a.key.localeCompare(b.key))
    for (let offset = 0; offset < owners.length; offset += OWNERS_PER_PART) {
        const part = owners
            .slice(offset, offset + OWNERS_PER_PART)
            .map(({ key, sourceId, hostId, state }) => ({ key, sourceId, hostId, state }))
        // oxlint-disable-next-line no-await-in-loop -- The encrypted journal is ordered by sequence.
        await emit(part)
    }
}
