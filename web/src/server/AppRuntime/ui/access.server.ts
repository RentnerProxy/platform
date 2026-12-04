import '@tanstack/react-start/server-only'

import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import { appUiExtensions } from '@/lib/AppUi/extensions.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    qualifyAppRuntimePermission,
    readAppUiActorInTransaction,
    readAppUiPrincipalInTransaction,
} from '../authority.server.ts'
import { appRuntimeTransaction, withAppRuntimeErrors } from '../services.server.ts'
import { AppRuntimeAuthorityError, type AppRuntimeIdentity } from '../Types/authority.types.ts'
import { resolveNativePresentation } from './native-presentation.server.ts'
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
        const principal = await readAppUiPrincipalInTransaction(transaction, app, actor)
        const { appId, installationId, generation, name, slots, routes, dialogs, events } = app
        // The UI bridge context requires unique keys in ascending ASCII order.
        const permissionKeys = [...new Set(app.permissionKeys)]
            .filter((key) =>
                principal.appPermissions.includes(qualifyAppRuntimePermission(appId, key)),
            )
            .toSorted()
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
            ...appUiExtensions(app, permissionKeys),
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
