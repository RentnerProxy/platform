import '@tanstack/react-start/server-only'
import {
    APP_DOCKER_CONNECTION_ID,
    APP_DOCKER_INVENTORY_CAPABILITY,
} from '@/config/docker-discovery.config.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    APP_RUNTIME_SUPPORT_CAPABILITIES,
    requireAppRuntimeAuthorization,
    resolveAppRuntimePrincipalInTransaction,
} from './authority.server.ts'
import {
    AppRuntimeAuthorityError,
    type AppRuntimeCredentials,
    type AppRuntimePrincipal,
} from './Types/authority.types.ts'

/** The generation reader already excludes grants for undeclared capabilities and profiles. */
export async function requireDiscoveryService(
    transaction: AuthTransaction,
    credentials: AppRuntimeCredentials,
): Promise<AppRuntimePrincipal> {
    const principal = await resolveAppRuntimePrincipalInTransaction(transaction, credentials)
    if (
        principal.kind !== 'service' ||
        principal.identity.appId !== 'rentnerproxy.docker-discovery'
    )
        throw new AppRuntimeAuthorityError('forbidden')
    requireAppRuntimeAuthorization(
        principal,
        APP_RUNTIME_SUPPORT_CAPABILITIES.provider,
        'docker-discovery',
    )
    requireAppRuntimeAuthorization(
        principal,
        APP_DOCKER_INVENTORY_CAPABILITY,
        APP_DOCKER_CONNECTION_ID,
    )
    return principal
}
