import '@tanstack/react-start/server-only'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    readLegacyFeatureOwnerInTransaction,
    withSettledPlatformOwnedLegacyFeature,
} from '@/server/LegacyHandoff/ownership.server.ts'
import { lockProxyRuntimeSettings } from '@/server/ProxyRuntime/proxy-runtime-settings.ts'

/** A read avoids unnecessary observations. Every write also takes the transaction lock below. */
export async function platformOwnsDiscovery(transaction: AuthTransaction): Promise<boolean> {
    return (
        (await readLegacyFeatureOwnerInTransaction(transaction, 'docker-discovery')).owner ===
        'platform'
    )
}

/**
 * Take the shared domain lock before the runtime lock. Both last until commit, including
 * controller saves, host mutations and registry changes. A rolled-back export leaves the
 * waiting writer eligible, while an exported or committed journal entry fences it.
 */
export async function lockDiscoveryWriter(transaction: AuthTransaction): Promise<boolean> {
    const admission = await withSettledPlatformOwnedLegacyFeature(
        transaction,
        'docker-discovery',
        () => lockProxyRuntimeSettings(transaction),
    )
    return admission.owned
}
