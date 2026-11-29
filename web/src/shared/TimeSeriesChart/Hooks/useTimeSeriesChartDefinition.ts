import { crosshair, defineChart, lineY } from '@tanstack/charts'
import { scaleLinear } from '@tanstack/charts/scales/linear'
import { tooltip as tooltipExtension } from '@tanstack/charts/tooltip'
import { portal } from '@tanstack/charts/tooltip/portal'
import { useMemo } from 'react'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { TimeSeriesChartOptions } from '../Types/time-series-chart.types.ts'

const tooltipClassName = String.raw`[--ts-chart-tooltip-background:var(--theme-surface-raised)] [--ts-chart-tooltip-color:var(--theme-ink-soft)] [--ts-chart-tooltip-border:1px_solid_var(--theme-border-strong)] [--ts-chart-tooltip-border-radius:0.75rem] [--ts-chart-tooltip-shadow:var(--shadow-surface)] [--ts-chart-tooltip-padding:0.75rem] [&_.ts-chart-tooltip\_\_rows]:grid [&_.ts-chart-tooltip\_\_rows]:gap-1.5 [&_.ts-chart-tooltip\_\_row:first-child>span:last-child]:font-mono [&_.ts-chart-tooltip\_\_row:first-child>span:last-child]:text-lg [&_.ts-chart-tooltip\_\_row:first-child>span:last-child]:font-bold`

/**
 * A line of values over time in the platform's chart style: a zero-based value axis, time ticks that
 * show the day once the series spans more than one, a crosshair and a tooltip per point.
 */
export default function useTimeSeriesChartDefinition<Row extends { readonly id: string }>({
    id,
    rows,
    time,
    value,
    formatValue,
    tooltip,
}: TimeSeriesChartOptions<Row>) {
    const { locale } = useTranslationStore()
    return useMemo(() => {
        const sorted = rows.toSorted((a, b) => time(a).getTime() - time(b).getTime())
        const [firstRow] = sorted
        const lastRow = sorted.at(-1)
        const first = firstRow ? time(firstRow).getTime() : 0
        const last = lastRow ? time(lastRow).getTime() : 1
        const maximum = Math.max(1, ...sorted.map((row) => value(row) ?? 0))
        const ticks = new Intl.DateTimeFormat(locale, {
            ...(last - first > 86_400_000 ? ({ day: 'numeric', month: 'short' } as const) : {}),
            hour: '2-digit',
            minute: '2-digit',
        })
        return defineChart({
            marks: [
                lineY(sorted, {
                    id,
                    key: (row) => row.id,
                    x: (row) => time(row).getTime(),
                    y: (row) => value(row),
                    points: true,
                    stroke: 'var(--color-brand-500)',
                    strokeWidth: 2,
                }),
                crosshair({
                    x: true,
                    y: false,
                    stroke: 'var(--theme-muted)',
                    strokeDasharray: '3 4',
                }),
            ],
            scales: {
                x: {
                    scale: () => scaleLinear().domain([first, last]),
                    axis: { ticks: { count: 4, format: (tick) => ticks.format(Number(tick)) } },
                },
                y: {
                    scale: () => scaleLinear().domain([0, maximum]),
                    nice: true,
                    grid: true,
                    axis: {
                        ticks: {
                            ...(maximum <= 1 ? { values: [0, 1] } : { count: 4 }),
                            format: (tick) => formatValue(Number(tick)),
                        },
                    },
                },
            },
            margin: { left: 65, right: 15, top: 12, bottom: 30 },
            focus: 'nearest-x',
            tooltip: {
                use: tooltipExtension,
                portal,
                className: tooltipClassName,
                content: (points) => {
                    const row = points[0]?.datum
                    const content = row ? tooltip(row) : null
                    return content
                        ? { title: content.title, rows: [...content.rows] }
                        : { rows: [] }
                },
            },
            focusRing: {
                fill: 'var(--theme-surface-raised)',
                stroke: 'var(--color-brand-500)',
                strokeWidth: 2,
            },
            theme: {
                foreground: 'var(--theme-ink-soft)',
                muted: 'var(--theme-muted)',
                grid: 'var(--theme-border)',
                background: 'transparent',
            },
        })
    }, [formatValue, id, locale, rows, time, tooltip, value])
}
