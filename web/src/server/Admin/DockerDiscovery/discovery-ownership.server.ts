import '@tanstack/react-start/server-only'
import type { AppUiPlatformBinding } from '@/lib/AppUi/contract.ts'
import { readAppRuntimeLiveServiceInTransaction } from '@/server/AppRuntime/authority.server.ts'
import { requireDiscoveryService } from '@/server/AppRuntime/discovery-authority.server.ts'
import { AppRuntimeAuthorityError } from '@/server/AppRuntime/Types/authority.types.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    readLegacyFeatureOwnerInTransaction,
    shareLegacyFeatureDomain,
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

export function readDiscoveryOwner(transaction: AuthTransaction) {
    return readLegacyFeatureOwnerInTransaction(transaction, 'docker-discovery')
}

export async function readDiscoveryProvider(
    transaction: AuthTransaction,
    installationId: string,
    expectedGeneration?: number,
) {
    const live = await readAppRuntimeLiveServiceInTransaction(transaction, installationId)
    if (
        !live ||
        (expectedGeneration !== undefined &&
            live.principal.identity.generation !== expectedGeneration)
    )
        return null
    try {
        return await requireDiscoveryService(transaction, { identity: live.principal.identity })
    } catch (error) {
        if (error instanceof AppRuntimeAuthorityError) return null
        throw error
    }
}

/** App authority precedes the domain lock. Recheck ownership after waiting for a handoff. */
export async function lockDiscoveryManagement(
    transaction: AuthTransaction,
    appPage: AppUiPlatformBinding | undefined,
    safetyAction = false,
): Promise<boolean> {
    const owner = await readDiscoveryOwner(transaction)
    if (owner.owner === 'platform') return lockDiscoveryWriter(transaction)
    if (owner.owner === 'handoff') return false
    if (
        !safetyAction &&
        (appPage?.installationId !== owner.installationId ||
            !(await readDiscoveryProvider(transaction, owner.installationId, appPage.generation)))
    )
        return false

    await shareLegacyFeatureDomain(transaction, 'docker-discovery')
    const settled = await readDiscoveryOwner(transaction)
    if (settled.owner !== 'app' || settled.installationId !== owner.installationId) return false
    await lockProxyRuntimeSettings(transaction)
    return true
}
