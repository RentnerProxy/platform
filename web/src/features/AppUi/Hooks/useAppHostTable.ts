import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import { APP_HOST_TABLE } from '@/config/app-extensions.config.ts'
import type { AppUiHostCell, AppUiHostCellUnit } from '@/lib/AppUi/contract.ts'
import { nativeText } from '@/lib/AppUi/native-presentation.ts'
import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { useAppUi } from '../AppUiProvider.tsx'
import { readAppHostTablesHandler } from '../middleware.ts'
import type {
    AppHostCellView,
    AppHostTableAction,
    AppHostTableColumn,
    AppHostTableView,
} from '../Types/app-host-table.types.ts'

const units: Record<AppUiHostCellUnit, Intl.NumberFormatOptions> = {
    ms: { style: 'unit', unit: 'millisecond', unitDisplay: 'short' },
    s: { style: 'unit', unit: 'second', unitDisplay: 'short' },
    percent: { style: 'unit', unit: 'percent', unitDisplay: 'short' },
    count: {},
}

/**
 * The app columns and row actions of the proxy host table for the visible hosts. One request per
 * page asks every app at once, apart from the host list, so the table renders first; an app that
 * is missing from a successful answer, or any failed request, shows its columns as unavailable.
 */
export default function useAppHostTable(hosts: readonly ProxyHostSummary[]): AppHostTableView {
    const appUi = useAppUi()
    const { locale } = useTranslationStore()
    const apps = useMemo(
        () =>
            (appUi?.apps ?? []).filter(
                (app) => app.hostColumns.length > 0 || app.hostActions.length > 0,
            ),
        [appUi?.apps],
    )
    const ids = useMemo(
        () => hosts.map((host) => host.id).slice(0, APP_HOST_TABLE.maxHosts),
        [hosts],
    )
    const sessionId = appUi?.sessionId ?? null
    const active = sessionId !== null && apps.length > 0 && ids.length > 0
    const query = useQuery({
        queryKey: [
            'app-host-table',
            sessionId,
            apps.map((app) => `${app.installationId}:${app.generation}`),
            ids.toSorted(),
        ],
        queryFn: ({ signal }) =>
            readAppHostTablesHandler({ data: { sessionId: sessionId!, proxyHostIds: ids }, signal }),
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
        const answer = query.isError ? undefined : query.data
        const tables = new Map(
            (answer ?? []).flatMap((table) => {
                const app = apps.find((entry) => entry.installationId === table.installationId)
                // An answer for another generation waits for the inventory to catch up.
                return app?.generation === table.generation
                    ? [[table.installationId, table] as const]
                    : []
            }),
        )
        const actions = apps.flatMap((app) =>
            app.hostActions.map(
                (action): AppHostTableAction => ({
                    key: `${app.installationId}:${action.id}`,
                    installationId: app.installationId,
                    actionId: action.id,
                    label: nativeText(action.title, locale),
                    route: action.route,
                }),
            ),
        )
        const columns = apps.flatMap((app) =>
            app.hostColumns.map(
                (column): AppHostTableColumn => ({
                    key: `${app.installationId}:${column.id}`,
                    installationId: app.installationId,
                    columnId: column.id,
                    header: nativeText(column.title, locale),
                    ...(column.action !== undefined && {
                        actionKey: `${app.installationId}:${column.action}`,
                    }),
                }),
            ),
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
                measure: new Intl.NumberFormat(locale, units[cell.measure.unit]).format(
                    cell.measure.value,
                ),
            }),
        })
        return {
            columns,
            actions,
            cell(column, hostId) {
                if (query.isPending) return { state: 'loading' }
                const data = tables
                    .get(column.installationId)
                    ?.columns.find(({ id }) => id === column.columnId)
                if (!data || data.status !== 'available') return { state: 'unavailable' }
                const cell = data.cells[hostId]
                return cell ? format(cell) : { state: 'noData' }
            },
            actionsFor(hostId) {
                return actions.filter((action) =>
                    tables.get(action.installationId)?.coveredHostIds.includes(hostId),
                )
            },
        }
    }, [apps, locale, query.data, query.isError, query.isPending, timeFormatter])
}
