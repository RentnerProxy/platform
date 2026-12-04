import '@tanstack/react-start/server-only'

import { PERMISSIONS } from '@/config/permissions.config.ts'
import { APP_HOST_TABLE } from '@/config/app-extensions.config.ts'
import type { AppUiHostColumnData, AppUiHostTable } from '@/lib/AppUi/contract.ts'
import {
    parseHostCells,
    resolveAppExtensions,
    type AppHostColumnExtension,
    type ResolvedAppExtensions,
} from '@/lib/AppUi/extensions.ts'
import {
    readExistingProxyHostIdsInTransaction,
    readProxyHostOwnersInTransaction,
} from '@/server/Admin/ProxyHostManagement/proxy-hosts.storage.server.ts'
import {
    isAppRuntimeAuthorized,
    qualifyAppRuntimePermission,
    readAppUiActorInTransaction,
    readAppUiPrincipalInTransaction,
} from '../authority.server.ts'
import { readHosts } from '../hosts.server.ts'
import { appRuntimeTransaction } from '../services.server.ts'
import { AppRuntimeAuthorityError } from '../Types/authority.types.ts'
import {
    appUiEnabled,
    nativeAppUiCall,
    nativeAppUis,
    type NativeAppUi,
} from './transport.server.ts'

interface HostTableScope {
    readonly app: NativeAppUi
    readonly extensions: ResolvedAppExtensions | undefined
    readonly ownedHostIds: string[]
    readonly heldKeys: readonly string[]
    readonly coveredHostIds: string[]
}

/**
 * The host table extensions of every app for one page of hosts. Each app learns only about the
 * hosts its grants cover for this user; an app the user cannot use is left out, and a column whose
 * operation fails is unavailable without affecting the other columns.
 */
export async function readAppHostTables(
    sessionId: string,
    proxyHostIds: readonly string[],
    signal: AbortSignal,
    {
        appTimeoutMs = APP_HOST_TABLE.appTimeoutMs,
        includeOwners = false,
    }: { readonly appTimeoutMs?: number; readonly includeOwners?: boolean | undefined } = {},
): Promise<AppUiHostTable[]> {
    if (!appUiEnabled() || proxyHostIds.length === 0) return []
    const targets = (await nativeAppUis(signal)).flatMap((app) => {
        const extensions = resolveAppExtensions(app)
        const hasTable =
            extensions && (extensions.hostColumns.length > 0 || extensions.hostActions.length > 0)
        return hasTable || includeOwners
            ? [{ app, extensions: hasTable ? extensions : undefined }]
            : []
    })
    if (targets.length === 0) return []
    const scopes = await appRuntimeTransaction(signal, async (transaction) => {
        const actor = await readAppUiActorInTransaction(transaction, sessionId)
        // Apps are asked only about hosts that exist, in the order the table shows them.
        const existing = new Set(
            await readExistingProxyHostIdsInTransaction(transaction, proxyHostIds),
        )
        const hostIds = proxyHostIds.filter((id) => existing.has(id))
        const owners =
            includeOwners && actor.actor.permissions.includes(PERMISSIONS.PROXY_HOSTS_VIEW)
                ? await readProxyHostOwnersInTransaction(transaction, hostIds)
                : []
        // Ownership is platform metadata. Its display needs host viewing and the same app
        // visibility as the session inventory; owner-only rows never grant an app a host read.
        const ownersByInstallation = Map.groupBy(owners, (owner) => owner.installationId)
        const visible: HostTableScope[] = []
        for (const { app, extensions } of targets) {
            const ownedHostIds =
                ownersByInstallation.get(app.installationId)?.map((owner) => owner.proxyHostId) ??
                []
            if (!extensions && ownedHostIds.length === 0) continue
            try {
                // oxlint-disable-next-line no-await-in-loop -- Keep installation locks ordered on one connection.
                const principal = await readAppUiPrincipalInTransaction(
                    transaction,
                    app,
                    actor,
                    Boolean(extensions),
                )
                visible.push({
                    app,
                    extensions,
                    ownedHostIds,
                    heldKeys: app.permissionKeys.filter((key) =>
                        principal.appPermissions.includes(
                            qualifyAppRuntimePermission(app.appId, key),
                        ),
                    ),
                    coveredHostIds: extensions
                        ? hostIds.filter((id) => isAppRuntimeAuthorized(principal, readHosts, id))
                        : [],
                })
            } catch (error) {
                if (!(error instanceof AppRuntimeAuthorityError)) throw error
            }
        }
        return visible
    })
    // Apps answer side by side, each within its own deadline inside the request's: a slow or
    // broken app shows only its own columns as unavailable.
    return Promise.all(
        scopes.map(async ({ app, extensions, heldKeys, coveredHostIds, ownedHostIds }) => {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(appTimeoutMs)])
            const columns: AppUiHostColumnData[] = []
            for (const column of extensions?.hostColumns ?? []) {
                if (column.permission !== undefined && !heldKeys.includes(column.permission))
                    continue
                columns.push(
                    // oxlint-disable-next-line no-await-in-loop -- An app answers its columns in turn.
                    await readColumn(sessionId, app, column, coveredHostIds, deadline, signal),
                )
            }
            const table: AppUiHostTable = {
                installationId: app.installationId,
                generation: app.generation,
                coveredHostIds,
                columns,
            }
            if (ownedHostIds.length > 0) table.ownedHostIds = ownedHostIds
            return table
        }),
    )
}

/**
 * One column's cells. `deadline` bounds this app's answer; only the end of the whole request,
 * `request`, fails the table.
 */
async function readColumn(
    sessionId: string,
    app: NativeAppUi,
    column: AppHostColumnExtension,
    coveredHostIds: string[],
    deadline: AbortSignal,
    request: AbortSignal,
): Promise<AppUiHostColumnData> {
    if (coveredHostIds.length === 0) return { id: column.id, status: 'available', cells: {} }
    const binding = {
        installationId: app.installationId,
        generation: app.generation,
        operationId: column.operation,
    }
    try {
        const answer = await nativeAppUiCall(
            {
                ...binding,
                idempotencyKey: crypto.randomUUID(),
                payload: { proxyHostIds: coveredHostIds },
            },
            sessionId,
            { kind: 'hostTable' },
            deadline,
        )
        const cells = Array.isArray(answer.cells) ? answer.cells : []
        return {
            id: column.id,
            status: 'available',
            cells: parseHostCells(cells, new Set(coveredHostIds)),
        }
    } catch (error) {
        if (request.aborted) throw error
        return { id: column.id, status: 'unavailable' }
    }
}
