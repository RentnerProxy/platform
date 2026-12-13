import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import { APP_HOST_TABLE } from '@/config/app-extensions.config.ts'
import type { AppUiHostCell } from '@/lib/AppUi/contract.ts'
import { HOST_POOL_EDITOR } from '@/lib/AppUi/host-pool-editor.ts'
import { nativeText } from '@/lib/AppUi/native-presentation.ts'
import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { useAppUi } from '../AppUiProvider.tsx'
import { appUiMeasureFormats } from '../appUiPresentation.ts'
import { readAppHostTablesHandler } from '../middleware.ts'
import type {
    AppHostCellView,
    AppHostTableAction,
    AppHostTableColumn,
    AppHostTableView,
} from '../Types/app-host-table.types.ts'

/**
 * The app columns and row actions of the proxy host table for the visible hosts. One request per
 * page asks every app at once, apart from the host list, so the table renders first; an app that
 * is missing from a successful answer, or any failed request, shows its columns as unavailable.
 */
export default function useAppHostTable(hosts: readonly ProxyHostSummary[]): AppHostTableView {
    const appUi = useAppUi()
    const { locale } = useTranslationStore()
    const includeOwners = hosts.some((host) => host.appManaged)
    const apps = useMemo(
        () =>
            (appUi?.apps ?? []).filter(
                (app) => includeOwners || app.hostColumns.length > 0 || app.hostActions.length > 0,
            ),
        [appUi?.apps, includeOwners],
    )
    const ids = useMemo(
        () => hosts.map((host) => host.id).slice(0, APP_HOST_TABLE.maxHosts),
        [hosts],
    )
    const sessionId = appUi?.sessionId ?? null
    const active = sessionId !== null && apps.length > 0 && ids.length > 0
    const {
        data: hostTables,
        isError,
        isPending,
    } = useQuery({
        queryKey: [
            'app-host-table',
            sessionId,
            apps.map((app) => `${app.installationId}:${app.generation}`),
            ids.toSorted(),
            includeOwners,
        ],
        queryFn: ({ signal }) =>
            readAppHostTablesHandler({
                data: {
                    sessionId: sessionId!,
                    proxyHostIds: ids,
                    ...(includeOwners && { includeOwners: true as const }),
                },
                signal,
            }),
        enabled: active,
        staleTime: APP_HOST_TABLE.staleTimeMs,
        refetchInterval: active ? APP_HOST_TABLE.refetchIntervalMs : false,
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: true,
        retry: false,
    })
    const timeFormatter = useMemo(
        () => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }),
        [locale],
    )

    return useMemo(() => {
        // A failed refetch keeps old data in the query; it never counts as current.
        const answer = isError ? undefined : hostTables
        const tables = new Map(
            (answer ?? []).flatMap((table) => {
                const app = apps.find((entry) => entry.installationId === table.installationId)
                // An answer for another generation waits for the inventory to catch up.
                return app?.generation === table.generation
                    ? [[table.installationId, table] as const]
                    : []
            }),
        )
        const ownerNames = new Map<string, string>()
        for (const app of apps) {
            for (const id of tables.get(app.installationId)?.ownedHostIds ?? [])
                ownerNames.set(id, app.name)
        }
        const managedHostIds = new Set(
            hosts
                .filter(({ appManaged, discovery }) => appManaged || discovery)
                .map(({ id }) => id),
        )
        const poolEditorInstallations = new Set(
            apps
                .filter(({ appId }) => appId === HOST_POOL_EDITOR.appId)
                .map(({ installationId }) => installationId),
        )
        const actions = apps.flatMap((app) =>
            app.hostActions.map((action): AppHostTableAction => ({
                key: `${app.installationId}:${action.id}`,
                installationId: app.installationId,
                actionId: action.id,
                label: nativeText(action.title, locale),
                route: action.route,
            })),
        )
        const columns = apps.flatMap((app) =>
            app.hostColumns.map((column): AppHostTableColumn => ({
                key: `${app.installationId}:${column.id}`,
                installationId: app.installationId,
                columnId: column.id,
                header: nativeText(column.title, locale),
                ...(column.action !== undefined && {
                    actionKey: `${app.installationId}:${column.action}`,
                }),
            })),
        )
        const format = (cell: AppUiHostCell): AppHostCellView => ({
            state: 'value',
            ...(cell.status && {
                status: { tone: cell.status.tone, label: nativeText(cell.status.label, locale) },
            }),
            ...(cell.text !== undefined && { text: cell.text }),
            ...(cell.time !== undefined && {
                time: { value: cell.time, label: timeFormatter.format(new Date(cell.time)) },
            }),
            ...(cell.measure && {
                measure: new Intl.NumberFormat(
                    locale,
                    appUiMeasureFormats[cell.measure.unit],
                ).format(cell.measure.value),
            }),
        })
        return {
            columns,
            actions,
            ownerNames,
            cell(column, hostId) {
                if (isPending) return { state: 'loading' }
                const data = tables
                    .get(column.installationId)
                    ?.columns.find(({ id }) => id === column.columnId)
                if (!data || data.status !== 'available') return { state: 'unavailable' }
                const cell = data.cells[hostId]
                return cell ? format(cell) : { state: 'noData' }
            },
            actionsFor(hostId) {
                return actions.filter(
                    ({ actionId, installationId }) =>
                        tables.get(installationId)?.coveredHostIds.includes(hostId) &&
                        !(
                            actionId === HOST_POOL_EDITOR.actionId &&
                            poolEditorInstallations.has(installationId) &&
                            managedHostIds.has(hostId)
                        ),
                )
            },
        }
    }, [apps, hosts, locale, hostTables, isError, isPending, timeFormatter])
}
