import type { ChartDefinition } from '@tanstack/charts/react'

export interface TimeSeriesTooltipRow {
    readonly label: string
    readonly value: string
    readonly color?: string
}

export interface TimeSeriesTooltip {
    readonly title: string
    readonly rows: readonly TimeSeriesTooltipRow[]
}

/** How a series of rows becomes a line over time; the functions must be memoized by the caller. */
export interface TimeSeriesChartOptions<Row extends { readonly id: string }> {
    /** Names the line mark, unique within the page. */
    readonly id: string
    readonly rows: readonly Row[]
    readonly time: (row: Row) => Date
    /** Null leaves a gap, such as a check without a response. */
    readonly value: (row: Row) => number | null
    readonly formatValue: (value: number) => string
    readonly tooltip: (row: Row) => TimeSeriesTooltip | null
}

export interface TimeSeriesChartProps<Row> {
    readonly title: string
    readonly description: string
    readonly height: number
    readonly definition: ChartDefinition<Row, number, number>
}
