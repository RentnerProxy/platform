import { matchesHostSearch } from '@/lib/HostTags/hostList.ts'
import type { Translate } from '../Types/proxy-hosts-table-logic.types.ts'
import type { ProxyHostsTableLogicResult } from '../Types/table-logic.types.ts'
import type { FilterFn } from '@tanstack/react-table'
import { createElement, useEffect, useMemo, useState } from 'react'
import useHostBulkSelection from '@/features/Admin/HostBulkActions/Hooks/useHostBulkSelection.ts'
import HostTagBadge from '@/features/Admin/HostTags/Components/HostTagBadge.tsx'
import { ProxyHostStatusCell } from '../Components/ProxyHostTableCells.tsx'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import useClientTable from '@/shared/Table/Hooks/useClientTable.ts'
import { createSortedUniqueFilterOptions } from '@/lib/Table/tableFilters.ts'
import type { ClientTableFeatures } from '@/shared/Table/Types/client-table.types.ts'
import type { TableColumnFilterConfigs } from '@/shared/Table/Types/table.types.ts'
import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import type { ProxyHostsTableProps } from '../../../Types/proxy-host-table.types.ts'
import useProxyHostsTableColumns from './useProxyHostsTableColumns.ts'
import useHostMonitoringSummaries from '../../../Hooks/useHostMonitoringSummaries.ts'
import useHostMonitoringAppSummaries from '../../../Hooks/useHostMonitoringAppSummaries.ts'
import useAppHostTable from '@/features/AppUi/Hooks/useAppHostTable.ts'
import { useAppUi } from '@/features/AppUi/AppUiProvider.tsx'
import type { AppHostTableColumn } from '@/features/AppUi/Types/app-host-table.types.ts'

const getProxyHostRowId = (host: ProxyHostSummary) => host.id

const createProxyHostGlobalFilter =
    (t: Translate, locale: string): FilterFn<ClientTableFeatures, ProxyHostSummary> =>
    (row, _columnId, filterValue) => {
        const search = String(filterValue).trim().toLocaleLowerCase(locale)
        if (!search) return true
        const host = row.original

        const status = host.enabled ? 'enabled' : 'disabled'
        return matchesHostSearch(host, search, locale, t('admin.proxyHosts.status.' + status), [
            status,
            t('admin.proxyHosts.scheme.' + host.forwardScheme),
        ])
    }

export default function useProxyHostsTableLogic(
    props: ProxyHostsTableProps,
): ProxyHostsTableLogicResult {
    const { locale, t } = useTranslationStore()
    const [showColumnFilters, setShowColumnFilters] = useState(false)
    const data = useMemo(() => [...props.proxyHosts], [props.proxyHosts])
    const monitoring = useHostMonitoringSummaries(props.proxyHosts, Boolean(props.onMonitoring))
    const selection = useHostBulkSelection<ProxyHostSummary>({
        kind: 'proxy',
        permissions: props.bulkPermissions ?? [],
        scope: JSON.stringify([
            props.remote?.initialState.globalFilter,
            props.remote?.initialState.columnFilters,
        ]),
        disabled: props.isPending || props.loading,
    })
    // Once an app owns monitoring, the built-in column and action are retired, and the column
    // shows the app's state instead, loaded apart from the host list.
    const { onMonitoring: _retired, ...withoutMonitoring } = props
    const appMonitoring = useHostMonitoringAppSummaries(
        props.proxyHosts,
        monitoring.handedOff && Boolean(props.onMonitoring),
    )
    // An owning app that declares extensions shows its own column instead of the handoff column.
    const appUi = useAppUi()
    const ownerExtended =
        appMonitoring.installationId !== null &&
        (appUi?.apps ?? []).some(
            (app) =>
                app.installationId === appMonitoring.installationId &&
                app.extensionCatalog !== undefined,
        )
    const showAppMonitoring = monitoring.handedOff && Boolean(props.onMonitoring) && !ownerExtended
    const appColumn = useMemo(
        () => (showAppMonitoring ? { onOpen: props.onAppMonitoring } : undefined),
        [props.onAppMonitoring, showAppMonitoring],
    )
    const appHostTable = useAppHostTable(props.proxyHosts)
    // Columns are rebuilt only when the declared app columns change, not on every refresh.
    const appColumnsKey = JSON.stringify(appHostTable.columns)
    const hasAppActions = appHostTable.actions.length > 0 && Boolean(props.onAppAction)
    const appExtensions = useMemo(
        () => ({
            columns: JSON.parse(appColumnsKey) as AppHostTableColumn[],
            hasActions: hasAppActions,
        }),
        [appColumnsKey, hasAppActions],
    )
    const hostColumns = useProxyHostsTableColumns(
        monitoring.handedOff ? withoutMonitoring : props,
        appColumn,
        appExtensions,
    )
    const columns = useMemo(
        () => (selection.state.enabled ? [selection.column, ...hostColumns] : hostColumns),
        [hostColumns, selection.column, selection.state.enabled],
    )
    const tableLogic = useClientTable({
        ...(props.remote ? { remote: props.remote } : {}),
        data,
        columns,
        getRowId: getProxyHostRowId,
        initialSorting: [{ id: 'createdAt', desc: true }],
        initialColumnVisibility: { status: false },
        globalFilterFn: useMemo(() => createProxyHostGlobalFilter(t, locale), [locale, t]),
    })
    const tagsById = useMemo(
        () => new Map((props.remote?.tags ?? []).map((tag) => [tag.id, tag])),
        [props.remote?.tags],
    )
    const columnFilterConfigs = useMemo<TableColumnFilterConfigs>(
        () => ({
            domains: {
                type: 'searchableSelect',
                placeholder: t('admin.proxyHosts.filters.domains'),
                options: createSortedUniqueFilterOptions(
                    props.remote?.domains ?? data.flatMap((host) => host.domains),
                ),
            },
            tags: {
                type: 'searchableSelect',
                placeholder: t('admin.hostTags.filter'),
                renderOption: (option) => {
                    const tag = tagsById.get(option.value)
                    return tag ? createElement(HostTagBadge, { tag }) : option.label
                },
                options: [
                    { value: 'untagged', label: t('admin.hostTags.untagged') },
                    ...(props.remote?.tags ?? []).map((tag) => ({
                        value: tag.id,
                        label: tag.name,
                    })),
                ],
            },
            forward: {
                type: 'select',
                placeholder: t('admin.proxyHosts.filters.allSchemes'),
                options: [
                    { label: t('admin.proxyHosts.scheme.http'), value: 'http' },
                    { label: t('admin.proxyHosts.scheme.https'), value: 'https' },
                ],
            },
            status: {
                type: 'select',
                placeholder: t('admin.proxyHosts.filters.allStatuses'),
                options: ['enabled', 'disabled'].map((value) => ({
                    label: t(`admin.proxyHosts.status.${value}`),
                    value,
                    content: createElement(ProxyHostStatusCell, { enabled: value === 'enabled' }),
                })),
            },
            createdAt: {
                type: 'dateRange',
            },
        }),
        [data, props.remote?.domains, props.remote?.tags, tagsById, t],
    )

    const clearSelection = selection.handler.clear
    const { columnFilters, globalFilter } = tableLogic.table.atoms
    useEffect(() => {
        const subscriptions = [
            columnFilters.subscribe(clearSelection),
            globalFilter.subscribe(clearSelection),
        ]
        return () => subscriptions.forEach((subscription) => subscription.unsubscribe())
    }, [clearSelection, columnFilters, globalFilter])

    return {
        table: tableLogic.table,
        state: {
            monitoringRows: monitoring.rows,
            appMonitoring,
            appHostTable: { view: appHostTable, onAction: props.onAppAction },
            showMonitoring: Boolean(props.onMonitoring),
            bulkIds: selection.state.ids,
            bulkOpen: selection.state.open,
            bulkEnabled: selection.state.enabled,
            bulkDisabled: selection.state.disabled,
            searchInput: tableLogic.state.searchInput,
            columnFilterConfigs,
            showColumnFilters,
        },
        handler: {
            handleToggleSelection: selection.handler.toggle,
            handleSelectPage: () =>
                selection.handler.selectPage(
                    tableLogic.table.getRowModel().rows.map((row) => row.id),
                ),
            handleClearSelection: clearSelection,
            handleBulkOpenChange: selection.handler.setOpen,
            handleSearchInputChange: tableLogic.handler.handleSearchInputChange,
            handleResetFilters: tableLogic.handler.handleResetFilters,
            toggleColumnFilters: () => setShowColumnFilters((visible) => !visible),
        },
    }
}
