import { Chart } from '@tanstack/charts/react'

import type { TimeSeriesChartProps } from './Types/time-series-chart.types.ts'

/** A captioned time series chart; build its definition with `useTimeSeriesChartDefinition`. */
export default function TimeSeriesChart<Row>({
    title,
    description,
    height,
    definition,
}: TimeSeriesChartProps<Row>) {
    return (
        <figure className="m-0 grid min-w-0 gap-2">
            <figcaption className="text-sm font-bold">{title}</figcaption>
            <Chart
                definition={definition}
                height={height}
                ariaLabel={title}
                ariaDescription={description}
                className="rounded-xl bg-surface-raised [&_svg:focus:not(:focus-visible)]:outline-none [&_svg:focus-visible]:outline-2 [&_svg:focus-visible]:outline-accent-ring"
            />
        </figure>
    )
}
