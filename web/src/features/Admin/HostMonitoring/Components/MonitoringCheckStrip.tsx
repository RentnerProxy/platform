import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import StatusStrip from '@/shared/StatusStrip/index.tsx'
import HostAvailabilityBadge from './HostAvailabilityBadge.tsx'
import type {
    MonitoringDialogHandler,
    MonitoringDialogState,
} from '../Types/host-monitoring-dialog.types.ts'

export default function MonitoringCheckStrip({
    slots,
    formatDate,
}: {
    readonly slots: MonitoringDialogState['checkSlots']
    readonly formatDate: MonitoringDialogHandler['formatDate']
}) {
    const { t } = useTranslationStore()
    return (
        <StatusStrip
            label={t('admin.hostMonitoring.observations')}
            gapLabel={t('admin.hostMonitoring.states.not_checked')}
            slots={slots.map(({ id, observation }) =>
                observation
                    ? {
                          id,
                          tone:
                              observation.status === 'healthy'
                                  ? 'positive'
                                  : observation.status === 'unhealthy'
                                    ? 'negative'
                                    : 'neutral',
                          label: `${formatDate(observation.checkedAt)} · ${t(`admin.hostMonitoring.states.${observation.status}`)}`,
                          tooltip: (
                              <div className="grid justify-items-start gap-2 text-left">
                                  <time dateTime={observation.checkedAt.toISOString()}>
                                      {formatDate(observation.checkedAt)}
                                  </time>
                                  <HostAvailabilityBadge availability={observation.status} />
                                  <dl className="m-0 grid grid-cols-[auto_auto] gap-x-4 gap-y-1">
                                      <dt className="text-muted">
                                          {t('admin.hostMonitoring.duration')}
                                      </dt>
                                      <dd className="m-0 text-right font-mono">
                                          {observation.durationMs === null
                                              ? '—'
                                              : `${observation.durationMs} ms`}
                                      </dd>
                                      <dt className="text-muted">
                                          {t('admin.hostMonitoring.httpStatus')}
                                      </dt>
                                      <dd className="m-0 text-right font-mono">
                                          {observation.httpStatus ?? '—'}
                                      </dd>
                                  </dl>
                                  <span>{t(`admin.hostMonitoring.codes.${observation.code}`)}</span>
                              </div>
                          ),
                      }
                    : { id, gap: true },
            )}
        />
    )
}
