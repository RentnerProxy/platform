import '@tanstack/react-start/server-only'

import { APP_DOCKER_CONNECTION_ID } from '@/config/docker-discovery.config.ts'
import { dockerDiscoveryController } from '@/server/Controller/docker-discovery.server.ts'
import { AppRuntimeProblem } from './problem.ts'
import { AppRuntimeAuthorityError } from './Types/authority.types.ts'

/** Project the controller's cached inventory under a current grant. */
export async function readGrantedAppDockerInventory(
    authorize: () => Promise<Date>,
    signal: AbortSignal,
    status = dockerDiscoveryController.status,
) {
    async function requireFreshAuthorization() {
        signal.throwIfAborted()
        const expiresAt = await authorize()
        signal.throwIfAborted()
        if (expiresAt.getTime() <= Date.now()) throw new AppRuntimeAuthorityError('unauthorized')
    }

    await requireFreshAuthorization()
    let snapshot: Awaited<ReturnType<typeof status>>
    try {
        snapshot = await status(signal)
    } catch {
        signal.throwIfAborted()
        throw new AppRuntimeProblem(
            503,
            'unavailable',
            'The configured Docker inventory is unavailable.',
        )
    }
    const inventory = {
        connectionId: APP_DOCKER_CONNECTION_ID,
        configurationRevision: snapshot.configuration.revision,
        configured: snapshot.configuration.settings.endpoint !== null,
        enabled: snapshot.configuration.settings.enabled,
        status: snapshot.status,
        stale: snapshot.stale,
        error: snapshot.error,
        candidates: snapshot.candidates.map(
            ({ containerId, sourceId, domains, target, issues }) => ({
                containerId,
                sourceId,
                domains,
                target,
                issues,
            }),
        ),
    }
    await requireFreshAuthorization()
    return inventory
}
