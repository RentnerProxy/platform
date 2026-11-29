import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useCallback, useMemo } from 'react'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import StatusStrip from '@/shared/StatusStrip/index.tsx'
import type { StatusStripTone } from '@/shared/StatusStrip/Types/status-strip.types.ts'
import DataTable from '@/shared/Table/index.tsx'
import TimeSeriesChart from '@/shared/TimeSeriesChart/index.tsx'
import useTimeSeriesChartDefinition from '@/shared/TimeSeriesChart/Hooks/useTimeSeriesChartDefinition.ts'
import { appUiBadgeClassName, appUiMeasureFormats, appUiTones } from '../../../appUiPresentation.ts'
import useRemoteDataTableLogic from '../Hooks/useRemoteDataTableLogic.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'

type ChartPoint = {
    readonly id: string
    readonly time: string
    readonly value: number | null
    readonly tone?: keyof typeof appUiTones | undefined
    readonly details?: readonly { readonly label: string; readonly value: string }[] | undefined
}

const chartHeights = { sm: 120, md: 180, lg: 260 } as const
const stripTones: Record<keyof typeof appUiTones, StatusStripTone> = {
    positive: 'positive',
    negative: 'negative',
    warning: 'warning',
    info: 'info',
    neutral: 'neutral',
    paused: 'neutral',
    stale: 'neutral',
}
const pointTime = (point: ChartPoint) => new Date(point.time)
const pointValue = (point: ChartPoint) => point.value

// A positive or unmarked point keeps the line's brand colour, as in the monitoring chart.
const toneColors: Record<keyof typeof appUiTones, string> = {
    positive: 'var(--color-brand-500)',
    negative: 'var(--theme-danger-text)',
    warning: 'var(--theme-warning-text)',
    info: 'var(--theme-info-text)',
    neutral: 'var(--theme-muted)',
    paused: 'var(--theme-muted)',
    stale: 'var(--theme-muted)',
}

function toneColor(tone: ChartPoint['tone']) {
    return tone ? toneColors[tone] : toneColors.positive
}

/** Label and value pairs in a tooltip, aligned like the platform's own. */
function DetailList({ details }: { readonly details: ChartPoint['details'] }) {
    if (!details?.length) return null
    return (
        <dl className="m-0 grid grid-cols-[auto_auto] gap-x-4 gap-y-1">
            {details.map((detail) => (
                <div key={detail.label} className="contents">
                    <dt className="text-muted">{detail.label}</dt>
                    <dd className="m-0 text-right font-mono">{detail.value}</dd>
                </div>
            ))}
        </dl>
    )
}

export function RemoteDataTable({ entry, slots, emit }: RemoteElementProps) {
    const { t } = useTranslationStore()
    const { props, table, state, handler } = useRemoteDataTableLogic(entry, emit)
    const itemLabel = props.itemLabel ?? t('appUi.rows')
    return (
        <DataTable
            table={table}
            title={props.heading ?? t('appUi.remote.table.title')}
            description={props.description}
            searchInput={state.searchInput}
            searchLabel={props.searchLabel ?? t('appUi.remote.table.search')}
            searchPlaceholder={props.searchPlaceholder ?? t('appUi.remote.table.searchPlaceholder')}
            enableSearch={props.searchable === true}
            showColumnFilters={state.showColumnFilters}
            enableColumnFilters={state.filterable}
            onSearchChange={handler.handleSearchInputChange}
            onToggleColumnFilters={handler.handleToggleColumnFilters}
            onResetFilters={handler.handleResetFilters}
            columnFilterConfigs={state.columnFilterConfigs}
            isLoading={props.loading === true}
            loadingLabel={t('appUi.remote.states.loading')}
            emptyState={{
                title: props.emptyHeading ?? t('appUi.remote.states.empty'),
                description: props.emptyDescription ?? null,
            }}
            filteredEmptyState={{
                title: t('appUi.remote.table.filteredEmptyTitle'),
                description: t('appUi.remote.table.filteredEmptyDescription'),
            }}
            itemLabel={itemLabel}
            action={slots.toolbar}
            tableMinWidthClassName={state.minWidth}
        />
    )
}

export function RemoteTimeSeriesChart({ entry }: RemoteElementProps) {
    const { label, description, height, unit, points } = useRemoteProperties(
        uiKitCatalog['ui-time-series-chart'].properties,
        entry,
    )
    const { locale } = useTranslationStore()
    const formats = useMemo(
        () => ({
            date: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }),
            value: new Intl.NumberFormat(locale, {
                ...appUiMeasureFormats[unit],
                maximumFractionDigits: unit === 'ms' || unit === 'count' ? 0 : 2,
            }),
        }),
        [locale, unit],
    )
    const formatValue = useCallback((value: number) => formats.value.format(value), [formats])
    const tooltip = useCallback(
        (point: ChartPoint) => ({
            title: formats.date.format(new Date(point.time)),
            rows: [
                {
                    label,
                    value: point.value === null ? '—' : formats.value.format(point.value),
                    color: toneColor(point.tone),
                },
                ...(point.details ?? []),
            ],
        }),
        [formats, label],
    )
    const definition = useTimeSeriesChartDefinition({
        id: `app-chart-${entry.id}`,
        rows: points,
        time: pointTime,
        value: pointValue,
        formatValue,
        tooltip,
    })
    return (
        <TimeSeriesChart
            title={label}
            description={description ?? label}
            height={chartHeights[height ?? 'md']}
            definition={definition}
        />
    )
}

export function RemoteStatusStrip({ entry }: RemoteElementProps) {
    const { label, slots, emptyLabel, items } = useRemoteProperties(
        uiKitCatalog['ui-status-strip'].properties,
        entry,
    )
    const { locale } = useTranslationStore()
    const strip = useMemo(() => {
        const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' })
        const count = slots ?? Math.max(1, items.length)
        const shown = items.slice(-count)
        return [
            ...Array.from({ length: count - shown.length }, (_, index) => ({
                id: `gap-${index}`,
                gap: true as const,
            })),
            ...shown.map((item) => {
                const time = date.format(new Date(item.time))
                const tone = appUiTones[item.tone]
                return {
                    id: item.id,
                    tone: stripTones[item.tone],
                    label: `${time} · ${item.label}`,
                    tooltip: (
                        <div className="grid justify-items-start gap-2 text-left">
                            <time dateTime={item.time}>{time}</time>
                            <span className={`${appUiBadgeClassName} ${tone.className}`}>
                                <tone.Icon aria-hidden="true" className="size-3.5" />
                                {item.label}
                            </span>
                            <DetailList details={item.details} />
                        </div>
                    ),
                }
            }),
        ]
    }, [items, locale, slots])
    return <StatusStrip label={label} gapLabel={emptyLabel} slots={strip} />
}
