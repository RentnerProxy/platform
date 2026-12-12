import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader, setResponseStatus } from '@tanstack/react-start/server'
import type { AppUiPlatformBinding } from '@/lib/AppUi/contract.ts'
import { appRecordId } from '@/lib/AppUi/identifiers.ts'
import { DockerDiscoveryError } from '@/server/Admin/DockerDiscovery/docker-discovery.errors.ts'
import { isAppPlatformViewAuthorized } from '@/server/AppRuntime/ui/access.server.ts'
import { appUiOpenInput, appUiSignal } from '@/server/AppRuntime/ui/transport.server.ts'
import { requireSessionService } from '@/server/Auth/Access/authorization.service.ts'
import { AuthDomainError } from '@/server/Auth/Core/errors.server.ts'
import { localizedActionFailure, throwLocalizedQueryError } from '@/server/Auth/transport.server.ts'
import {
    discoveryActionSchema,
    discoveryConnectSchema,
    discoveryInspectSchema,
} from '@/lib/DockerDiscovery/management.ts'
import {
    getDiscoveryOverviewService,
    connectDiscoveryService,
    inspectDiscoveryService,
    changeDiscoveryService,
} from '@/server/Admin/DockerDiscovery/discovery-management.service.ts'

const appPageBinding = appUiOpenInput
    .pick({ installationId: true, generation: true })
    .extend({ route: appRecordId })
const appPageInput = { appPage: appPageBinding.optional() }

async function requireDiscoveryAppPage(binding: AppUiPlatformBinding | undefined) {
    if (!binding) return
    const session = await requireSessionService()
    if (
        !(await isAppPlatformViewAuthorized(
            session.id,
            binding,
            'docker-discovery',
            appUiSignal(getRequest()),
        ))
    )
        throw new AuthDomainError('permission_denied', 'Docker Discovery app view is unavailable.')
}

async function discoveryAction<T>(
    binding: AppUiPlatformBinding | undefined,
    action: () => Promise<T>,
) {
    setResponseHeader('Cache-Control', 'private, no-store')
    try {
        await requireDiscoveryAppPage(binding)
        return { success: true as const, value: await action() }
    } catch (error) {
        if (!(error instanceof DockerDiscoveryError))
            return localizedActionFailure(
                error,
                'admin.dockerDiscovery.errors.controller_unavailable',
            )
        setResponseStatus(
            error.code === 'conflict' ? 409 : error.code === 'invalid_input' ? 422 : 503,
        )
        return { success: false as const, message: `admin.dockerDiscovery.errors.${error.code}` }
    }
}
export const getDiscoveryOverviewHandler = createServerFn({ method: 'GET' })
    .validator(appPageBinding.optional())
    .handler(async ({ data }) => {
        setResponseHeader('Cache-Control', 'private, no-store')
        try {
            await requireDiscoveryAppPage(data)
            return await getDiscoveryOverviewService(data)
        } catch (error) {
            throwLocalizedQueryError(error, 'admin.dockerDiscovery.errors.controller_unavailable')
        }
    })
export const connectDiscoveryHandler = createServerFn({ method: 'POST' })
    .validator(discoveryConnectSchema.extend(appPageInput))
    .handler(({ data: { appPage, ...data } }) =>
        discoveryAction(appPage, () => connectDiscoveryService(data, appPage)),
    )
export const inspectDiscoveryHandler = createServerFn({ method: 'POST' })
    .validator(discoveryInspectSchema.extend(appPageInput))
    .handler(({ data: { appPage, ...data } }) =>
        discoveryAction(appPage, () => inspectDiscoveryService(data, appPage)),
    )
export const changeDiscoveryHandler = createServerFn({ method: 'POST' })
    .validator(discoveryActionSchema.safeExtend(appPageInput))
    .handler(({ data: { appPage, ...data } }) =>
        discoveryAction(appPage, () => changeDiscoveryService(data, appPage)),
    )
