import '@tanstack/react-start/server-only'

import {
    APP_DOCKER_CONNECTION_ID,
    APP_DOCKER_INVENTORY_CAPABILITY,
} from '@/config/docker-discovery.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { AppUiPlatformBinding, AppUiSummary } from '@/lib/AppUi/contract.ts'
import { appUiExtensions, resolveAppExtensions } from '@/lib/AppUi/extensions.ts'
import { HOST_POOL_EDITOR } from '@/lib/AppUi/host-pool-editor.ts'
import type { AppUiPlatformView } from '@/lib/AppUi/native-presentation.ts'
import { appPageRoute } from '@/lib/AppUi/page-access.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    isAppRuntimeAuthorized,
    qualifyAppRuntimePermission,
    readAppUiActorInTransaction,
    readAppUiPrincipalInTransaction,
} from '../authority.server.ts'
import { appRuntimeTransaction, withAppRuntimeErrors } from '../services.server.ts'
import { AppRuntimeAuthorityError, type AppRuntimeIdentity } from '../Types/authority.types.ts'
import { resolveNativePresentation, resolvePlatformAppPages } from './native-presentation.server.ts'
import {
    appUiEnabled,
    nativeAppUi,
    nativeAppUis,
    uiProblems,
    type NativeAppUi,
} from './transport.server.ts'

type AppUiBinding = Pick<NativeAppUi, 'installationId' | 'generation'>
type AppUiActor = Awaited<ReturnType<typeof readAppUiActorInTransaction>>

async function summarize(
    transaction: AuthTransaction,
    app: NativeAppUi,
    actor: AppUiActor,
): Promise<AppUiSummary | null> {
    try {
        const platformPages = resolvePlatformAppPages(app)
        const principal = await readAppUiPrincipalInTransaction(
            transaction,
            app,
            actor,
            platformPages.length > 0,
        )
        const { appId, installationId, generation, name, slots, routes, dialogs, events } = app
        // The UI bridge context requires unique keys in ascending ASCII order.
        const permissionKeys = [...new Set(app.permissionKeys)]
            .filter((key) =>
                principal.appPermissions.includes(qualifyAppRuntimePermission(appId, key)),
            )
            .toSorted()
        const extensions = appUiExtensions(app, permissionKeys)
        if (appId === HOST_POOL_EDITOR.appId) {
            const editor = resolveAppExtensions(app)?.hostActions.find(
                ({ id }) => id === HOST_POOL_EDITOR.actionId,
            )
            if (
                editor?.permission !== HOST_POOL_EDITOR.permission ||
                editor.route !== HOST_POOL_EDITOR.route ||
                !principal.permissions.includes(PERMISSIONS.PROXY_HOSTS_UPDATE) ||
                !principal.permissions.includes(PERMISSIONS.PROXY_HOSTS_VIEW)
            )
                extensions.hostActions = extensions.hostActions.filter(
                    ({ id }) => id !== HOST_POOL_EDITOR.actionId,
                )
        }
        const canOpenPlatformViews =
            extensions.extensionCatalog !== undefined &&
            platformPages.length > 0 &&
            isAppRuntimeAuthorized(
                principal,
                APP_DOCKER_INVENTORY_CAPABILITY,
                APP_DOCKER_CONNECTION_ID,
                [PERMISSIONS.PROXY_HOSTS_VIEW],
            )
        const pages = canOpenPlatformViews
            ? extensions.pages.map((page) => {
                  const surface = platformPages.find(({ route }) => route === page.route)
                  return surface ? { ...page, platformView: surface.view } : page
              })
            : extensions.pages
        return {
            appId,
            installationId,
            generation,
            // Read from the same generation row as the keys, so the frame bound to this
            // generation decides the context members with its own bridge version.
            uiBridgeVersion: principal.uiBridgeVersion,
            name,
            slots,
            routes,
            dialogs,
            events,
            ...(resolveNativePresentation(app) && { native: true as const }),
            permissionKeys,
            ...extensions,
            pages,
        }
    } catch (error) {
        if (error instanceof AppRuntimeAuthorityError) return null
        throw error
    }
}

export async function listAuthorizedAppUis(
    sessionId: string,
    signal: AbortSignal,
): Promise<AppUiSummary[]> {
    if (!appUiEnabled()) return []
    try {
        const apps = await nativeAppUis(signal)
        if (apps.length === 0) return []
        return await appRuntimeTransaction(signal, async (transaction) => {
            const actor = await readAppUiActorInTransaction(transaction, sessionId)
            const visible: AppUiSummary[] = []
            for (const app of apps) {
                // oxlint-disable-next-line no-await-in-loop -- Keep installation locks ordered on one connection.
                const summary = await summarize(transaction, app, actor)
                if (summary) visible.push(summary)
            }
            return visible
        })
    } catch (error) {
        if (error instanceof AppRuntimeAuthorityError) return []
        throw uiProblems.unavailable
    }
}

export async function activeAppUi(
    binding: AppUiBinding,
    signal: AbortSignal,
): Promise<NativeAppUi> {
    if (!appUiEnabled()) throw uiProblems.missing
    const found = await nativeAppUi(binding, signal).catch((error: unknown) => {
        if (error === uiProblems.missing) throw uiProblems.stale
        throw error
    })
    if (found.installationId !== binding.installationId || found.generation !== binding.generation)
        throw uiProblems.stale
    return found
}

export async function isAppPlatformViewAuthorized(
    sessionId: string,
    binding: AppUiPlatformBinding,
    view: AppUiPlatformView,
    signal: AbortSignal,
): Promise<boolean> {
    try {
        const app = await activeAppUi(binding, signal)
        return await appRuntimeTransaction(signal, async (transaction) => {
            const actor = await readAppUiActorInTransaction(transaction, sessionId)
            const summary = await summarize(transaction, app, actor)
            return (
                summary !== null &&
                appPageRoute(summary, binding.route, undefined)?.platformView === view
            )
        })
    } catch (error) {
        if (
            error === uiProblems.missing ||
            error === uiProblems.stale ||
            error instanceof AppRuntimeAuthorityError
        )
            return false
        throw error
    }
}

export async function authorizeAppUi(
    sessionId: string,
    app: AppRuntimeIdentity,
    signal: AbortSignal,
): Promise<readonly string[]> {
    return withAppRuntimeErrors(() =>
        appRuntimeTransaction(signal, async (transaction) => {
            const actor = await readAppUiActorInTransaction(transaction, sessionId)
            const principal = await readAppUiPrincipalInTransaction(transaction, app, actor)
            return principal.appPermissions
        }),
    )
}
