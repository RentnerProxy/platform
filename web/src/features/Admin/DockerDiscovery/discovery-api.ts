import {
    getDiscoveryOverviewHandler,
    inspectDiscoveryHandler,
    connectDiscoveryHandler,
    changeDiscoveryHandler,
} from './middleware.ts'
import type { DiscoveryApi } from './Types/discovery-ui.types.ts'
import type { AppUiPlatformBinding } from '@/lib/AppUi/contract.ts'
function unwrap<T>(response: { success: true; value: T } | { success: false; message: string }): T {
    if (!response.success) throw new Error(response.message)
    return response.value
}
export function createDiscoveryApi(
    appPage?: AppUiPlatformBinding,
    sessionId?: string | null,
): DiscoveryApi {
    return {
        ...(appPage && {
            scope: JSON.stringify([
                sessionId,
                appPage.installationId,
                appPage.generation,
                appPage.route,
            ]),
        }),
        status: () => getDiscoveryOverviewHandler({ data: appPage }),
        inspect: async (data) =>
            unwrap(await inspectDiscoveryHandler({ data: { ...data, appPage } })),
        connect: async (data) =>
            unwrap(await connectDiscoveryHandler({ data: { ...data, appPage } })),
        change: async (data) =>
            unwrap(await changeDiscoveryHandler({ data: { ...data, appPage } })),
    }
}

export const discoveryApi = createDiscoveryApi()
