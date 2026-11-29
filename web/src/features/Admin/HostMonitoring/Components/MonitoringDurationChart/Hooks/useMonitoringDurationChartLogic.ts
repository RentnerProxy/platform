import { useCallback, useMemo } from 'react'
import { durationSeries } from '@/lib/HostMonitoring/presentation.ts'
import type { HostMonitoringObservationView } from '@/lib/HostMonitoring/Types/host-monitoring-client.types.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import useTimeSeriesChartDefinition from '@/shared/TimeSeriesChart/Hooks/useTimeSeriesChartDefinition.ts'
import type { MonitoringDurationChartProps } from '../Types/duration-chart.types.ts'

type DurationRow = ReturnType<typeof durationSeries<HostMonitoringObservationView>>[number]

const checkedAt = (row: DurationRow) => row.checkedAt
const duration = (row: DurationRow) => row.durationMs

export default function useMonitoringDurationChartLogic(
    observations: MonitoringDurationChartProps['observations'],
) {
    const { t, locale } = useTranslationStore()
    const rows = useMemo(() => durationSeries(observations), [observations])
    const formats = useMemo(
        () => ({
            date: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }),
            milliseconds: new Intl.NumberFormat(locale, {
                style: 'unit',
                unit: 'millisecond',
                unitDisplay: 'short',
                maximumFractionDigits: 0,
            }),
        }),
        [locale],
    )
    const formatValue = useCallback(
        (value: number) => formats.milliseconds.format(value),
        [formats],
    )
    const tooltip = useCallback(
        (row: DurationRow) =>
            row.durationMs === null
                ? null
                : {
                      title: formats.date.format(row.checkedAt),
                      rows: [
                          {
                              label: t('admin.hostMonitoring.duration'),
                              value: formats.milliseconds.format(row.durationMs),
                              color:
                                  row.status === 'unhealthy'
                                      ? 'var(--theme-danger-text)'
                                      : 'var(--color-brand-500)',
                          },
                          {
                              label: t('admin.hostMonitoring.status'),
                              value: t(`admin.hostMonitoring.states.${row.status}`),
                          },
                          {
                              label: t('admin.hostMonitoring.httpStatus'),
                              value: String(row.httpStatus ?? '—'),
                          },
                      ],
                  },
        [formats, t],
    )
    const definition = useTimeSeriesChartDefinition({
        id: 'monitoring-duration',
        rows,
        time: checkedAt,
        value: duration,
        formatValue,
        tooltip,
    })
    return {
        state: {
            definition,
            title: t('admin.hostMonitoring.chart'),
            description: t('admin.hostMonitoring.chartDescription'),
        },
    }
}
