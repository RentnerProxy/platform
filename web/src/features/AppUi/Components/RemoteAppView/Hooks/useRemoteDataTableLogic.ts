import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { sortFn_datetime } from '@tanstack/react-table'
import type { ColumnDef, FilterFn } from '@tanstack/react-table'
import { createElement, useCallback, useMemo, useState } from 'react'

import { createDateRangeFilter } from '@/lib/Table/tableFilters.ts'
import { ActionMenu } from '@/shared/ActionMenu/index.tsx'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import useClientTable from '@/shared/Table/Hooks/useClientTable.ts'
import type { ClientTableFeatures } from '@/shared/Table/Types/client-table.types.ts'
import type {
    ClientTableState,
    TableColumnFilterConfigs,
} from '@/shared/Table/Types/table.types.ts'
import type { RemoteUiElementEntry } from '@/lib/AppUi/remote-tree.ts'
import { remoteTableDate } from '@/lib/AppUi/remote-table-time.ts'
import { appUiMeasureFormats } from '../../../appUiPresentation.ts'
import RemoteTableCell from '../Components/RemoteTableCell.tsx'
import type {
    RemoteCellFormats,
    RemoteElementProps,
    RemoteTableCellValue,
    RemoteTableColumn,
    RemoteTableQuery,
    RemoteTableRow,
} from '../Types/remote-app-view.types.ts'
import useRemoteProperties from './useRemoteProperties.ts'

const getRowId = (row: RemoteTableRow) => row.id
const dateFilter = createDateRangeFilter<RemoteTableRow>()

function readCell(row: RemoteTableRow, columnId: string): RemoteTableCellValue | undefined {
    return Object.hasOwn(row.cells, columnId) ? row.cells[columnId] : undefined
}

/** The value a cell sorts and filters by; time columns sort as dates. */
function sortValue(column: RemoteTableColumn, cell: RemoteTableCellValue | undefined) {
    if (cell === undefined || cell === null) return undefined
    if (typeof cell === 'string') return column.kind === 'time' ? remoteTableDate(cell) : cell
    if (typeof cell === 'number') return cell
    if ('badge' in cell) return cell.badge.label
    if ('time' in cell) return remoteTableDate(cell.time)
    if ('measure' in cell) return cell.measure.value
    return cell.httpStatus
}

/** The text a user sees in a cell, which search and text filters match against. */
function cellText(
    column: RemoteTableColumn,
    cell: RemoteTableCellValue | undefined,
    formats: RemoteCellFormats,
) {
    if (cell === undefined || cell === null) return ''
    // A plain string in a time column shows as a localized time, so it is searched as one.
    if (typeof cell === 'string')
        return column.kind === 'time' ? (formats.time(cell) ?? cell) : cell
    if (typeof cell === 'number') return formats.number.format(cell)
    if ('badge' in cell) return cell.badge.label
    if ('time' in cell) return formats.time(cell.time) ?? cell.time
    if ('measure' in cell) return formats.measure(cell.measure.value, cell.measure.unit)
    return String(cell.httpStatus)
}

/** The value a select filter option names: the plain value, a badge label or an HTTP status. */
function choiceValue(cell: RemoteTableCellValue | undefined) {
    if (cell === undefined || cell === null) return ''
    if (typeof cell === 'string' || typeof cell === 'number') return String(cell)
    if ('badge' in cell) return cell.badge.label
    if ('time' in cell) return cell.time
    if ('measure' in cell) return String(cell.measure.value)
    return String(cell.httpStatus)
}

function tableQuery(state: ClientTableState): RemoteTableQuery {
    const [sort] = state.sorting
    return {
        search: typeof state.globalFilter === 'string' ? state.globalFilter : '',
        filters: state.columnFilters.map((filter) => ({ column: filter.id, value: filter.value })),
        sort: sort ? { column: sort.id, desc: sort.desc } : null,
        page: { index: state.pagination.pageIndex, size: state.pagination.pageSize },
    }
}

/**
 * An app table on the platform's table: client mode sorts, filters and pages the rows it has; in
 * remote mode every change is a `query` event and the app answers with the rows of that page.
 */
export default function useRemoteDataTableLogic(
    entry: RemoteUiElementEntry,
    emit: RemoteElementProps['emit'],
) {
    const props = useRemoteProperties(uiKitCatalog['ui-data-table'].properties, entry)
    const { t, locale } = useTranslationStore()
    const [showColumnFilters, setShowColumnFilters] = useState(false)
    const { columns: appColumns, rows, rowActions, mode, initialSort, pageSize, rowCount } = props
    const remote = mode === 'remote'
    const acts = entry.listeners.includes('action') && (rowActions?.length ?? 0) > 0
    const queries = entry.listeners.includes('query')

    const formats = useMemo<RemoteCellFormats>(() => {
        const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' })
        return {
            number: new Intl.NumberFormat(locale),
            time: (value) => {
                const timestamp = remoteTableDate(value)
                return timestamp === undefined ? undefined : date.format(timestamp)
            },
            measure: (value, unit) =>
                new Intl.NumberFormat(locale, appUiMeasureFormats[unit]).format(value),
        }
    }, [locale])

    const columns = useMemo<Array<ColumnDef<ClientTableFeatures, RemoteTableRow>>>(() => {
        const drawn: Array<ColumnDef<ClientTableFeatures, RemoteTableRow>> = appColumns.map(
            (column) => {
                const filterFn: FilterFn<ClientTableFeatures, RemoteTableRow> =
                    column.filter?.type === 'date-range'
                        ? dateFilter
                        : column.filter?.type === 'select'
                          ? (row, _id, value) =>
                                choiceValue(readCell(row.original, column.id)) === String(value)
                          : (row, _id, value) =>
                                cellText(column, readCell(row.original, column.id), formats)
                                    .toLocaleLowerCase(locale)
                                    .includes(String(value).toLocaleLowerCase(locale))
                return {
                    id: column.id,
                    accessorFn: (row) => sortValue(column, readCell(row, column.id)),
                    header: column.header,
                    enableSorting: column.sortable === true,
                    enableColumnFilter: column.filter !== undefined,
                    // Search matches the shown text of every column, including times and badges,
                    // whose sort values are no strings TanStack would search by itself.
                    enableGlobalFilter: true,
                    sortUndefined: 'last',
                    ...(column.kind === 'time' ? { sortFn: sortFn_datetime } : {}),
                    filterFn,
                    cell: ({ row }) =>
                        createElement(RemoteTableCell, {
                            kind: column.kind,
                            cell: readCell(row.original, column.id),
                            formats,
                        }),
                }
            },
        )
        if (!acts || !rowActions) return drawn
        return [
            ...drawn,
            {
                id: 'actions',
                header: t('common.actions'),
                enableSorting: false,
                enableColumnFilter: false,
                enableGlobalFilter: false,
                cell: ({ row }) =>
                    createElement(ActionMenu, {
                        items: rowActions.map((action) => ({
                            id: action.id,
                            label: action.label,
                            ...(action.destructive ? { destructive: true } : {}),
                            onSelect: () => emit('action', { action: action.id, row: row.id }),
                        })),
                        openOnHover: false,
                    }),
            },
        ]
    }, [acts, appColumns, emit, formats, locale, rowActions, t])

    const columnFilterConfigs = useMemo<TableColumnFilterConfigs>(
        () =>
            Object.fromEntries(
                appColumns.flatMap((column): Array<[string, TableColumnFilterConfigs[string]]> => {
                    const { filter } = column
                    if (!filter) return []
                    const placeholder = filter.placeholder
                        ? { placeholder: filter.placeholder }
                        : {}
                    if (filter.type === 'date-range') return [[column.id, { type: 'dateRange' }]]
                    if (filter.type === 'select')
                        return [
                            [
                                column.id,
                                { type: 'select', ...placeholder, options: filter.options ?? [] },
                            ],
                        ]
                    return [[column.id, { type: 'text', ...placeholder, maxLength: 200 }]]
                }),
            ),
        [appColumns],
    )

    const globalFilterFn = useMemo<FilterFn<ClientTableFeatures, RemoteTableRow>>(
        () => (row, _id, value) => {
            const search = String(value).trim().toLocaleLowerCase(locale)
            return appColumns
                .map((column) => cellText(column, readCell(row.original, column.id), formats))
                .join(' ')
                .toLocaleLowerCase(locale)
                .includes(search)
        },
        [appColumns, formats, locale],
    )

    const onStateChange = useCallback(
        (state: ClientTableState) => {
            if (queries) emit('query', { ...tableQuery(state) })
        },
        [emit, queries],
    )
    const data = useMemo(() => [...rows], [rows])
    const sorting = initialSort ? [{ id: initialSort.column, desc: initialSort.desc }] : []
    const { table, state, handler } = useClientTable({
        data,
        columns,
        getRowId,
        initialSorting: sorting,
        initialPageSize: pageSize ?? 10,
        globalFilterFn,
        ...(remote
            ? {
                  remote: {
                      rowCount: rowCount ?? rows.length,
                      initialState: {
                          globalFilter: '',
                          columnFilters: [],
                          sorting,
                          pagination: { pageIndex: 0, pageSize: pageSize ?? 10 },
                      },
                      onStateChange,
                  },
              }
            : {}),
    })

    return {
        props,
        table,
        state: {
            searchInput: state.searchInput,
            showColumnFilters,
            columnFilterConfigs,
            filterable: Object.keys(columnFilterConfigs).length > 0,
            minWidth:
                columns.length <= 3
                    ? 'min-w-[30rem]'
                    : columns.length <= 6
                      ? 'min-w-[46rem]'
                      : 'min-w-[60rem]',
        },
        handler: {
            handleSearchInputChange: handler.handleSearchInputChange,
            handleResetFilters: handler.handleResetFilters,
            handleToggleColumnFilters: () => setShowColumnFilters((current) => !current),
        },
    }
}
