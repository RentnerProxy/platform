import { createServerFn, createServerOnlyFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import type { CatalogSnapshot } from '@/lib/AppCatalog/contract.ts'
import { catalogProxyHostQuery, type CatalogProxyHostPage } from '@/lib/AppCatalog/grantApproval.ts'
import { appRecordId } from '@/lib/AppUi/identifiers.ts'
import { requireOwnerSessionService } from '@/server/Auth/Access/authorization.service.ts'
import { withCatalogHandoffState } from '@/server/AppRuntime/catalog/handoffs.server.ts'
import { listCatalogProxyHosts } from '@/server/AppRuntime/catalog/hosts.server.ts'
import {
    handleCatalogInstall,
    handleCatalogLifecycle,
} from '@/server/AppRuntime/catalog/http.server.ts'
import {
    nativeAppCatalog,
    nativeCatalogCrashLog,
} from '@/server/AppRuntime/catalog/transport.server.ts'
import { appRpcLimits } from '@/server/AppRuntime/contract.ts'
import { appUiEnabled, appUiSignal } from '@/server/AppRuntime/ui/transport.server.ts'

export const getAppCatalogHandler = createServerFn({ method: 'GET' }).handler(
    async (): Promise<CatalogSnapshot | 'forbidden' | null> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        try {
            await requireOwnerSessionService()
        } catch {
            return 'forbidden'
        }
        try {
            if (appUiEnabled()) {
                const deadline = performance.now() + appRpcLimits.requestMs
                const signal = appUiSignal(getRequest())
                const snapshot = await nativeAppCatalog(signal)
                return await withCatalogHandoffState(snapshot, signal, deadline)
            }
        } catch {
            return null
        }
        return null
    },
)

/** Read the most recent crash stderr without including it in the catalog snapshot. */
export const getAppCatalogCrashLogHandler = createServerFn({ method: 'GET' })
    .validator(appRecordId)
    .handler(async ({ data }) => {
        setResponseHeader('Cache-Control', 'private, no-store')
        try {
            await requireOwnerSessionService()
        } catch {
            return 'forbidden' as const
        }
        if (!appUiEnabled()) return 'unavailable' as const
        return nativeCatalogCrashLog(data, appUiSignal(getRequest())).catch(
            () => 'unavailable' as const,
        )
    })

/** The proxy hosts an Owner can approve for an app that requests access to selected hosts. */
export const getAppCatalogProxyHostsHandler = createServerFn({ method: 'GET' })
    .validator(catalogProxyHostQuery)
    .handler(async ({ data }): Promise<CatalogProxyHostPage | 'forbidden'> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        try {
            await requireOwnerSessionService()
        } catch {
            return 'forbidden'
        }
        return listCatalogProxyHosts(data)
    })

export const installAppCatalogHandler = createServerOnlyFn(handleCatalogInstall)
export const manageAppCatalogHandler = createServerOnlyFn(handleCatalogLifecycle)
