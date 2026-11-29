import TimeSeriesChart from '@/shared/TimeSeriesChart/index.tsx'
import useMonitoringDurationChartLogic from './Hooks/useMonitoringDurationChartLogic.ts'
import type { MonitoringDurationChartProps } from './Types/duration-chart.types.ts'

export default function MonitoringDurationChart({ observations }: MonitoringDurationChartProps) {
    const { state } = useMonitoringDurationChartLogic(observations)
    return (
        <TimeSeriesChart
            title={state.title}
            description={state.description}
            height={180}
            definition={state.definition}
        />
    )
}
