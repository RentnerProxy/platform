import {
    CheckCircle2,
    CircleHelp,
    Clock3,
    LoaderCircle,
    PauseCircle,
    TriangleExclamationPoint,
    XCircle,
} from 'lucide-react'

import type { AppUiHostCellTone } from '@/lib/AppUi/contract.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { AppHostTableCellProps } from '../Types/app-host-table.types.ts'

const badgeClassName =
    'inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-1 text-xs font-bold'
const tones: Record<AppUiHostCellTone, { className: string; Icon: typeof CheckCircle2 }> = {
    positive: {
        className: 'border-success-text/20 bg-success-bg text-success-text',
        Icon: CheckCircle2,
    },
    negative: {
        className: 'border-danger-text/20 bg-danger-bg text-danger-text',
        Icon: XCircle,
    },
    warning: {
        className: 'border-warning-text/20 bg-warning-text/10 text-warning-text',
        Icon: TriangleExclamationPoint,
    },
    neutral: { className: 'border-border bg-surface-raised text-muted', Icon: CircleHelp },
    paused: { className: 'border-border bg-surface-raised text-muted', Icon: PauseCircle },
    stale: { className: 'border-border bg-surface-raised text-muted', Icon: Clock3 },
}
const buttonClassName =
    'grid cursor-pointer gap-1.5 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-ring'

/** One app cell drawn with platform badges; it opens the app's row action when it has one. */
export default function AppHostTableCell({ view, hostName, onOpen }: AppHostTableCellProps) {
    const { t } = useTranslationStore()
    if (view.state === 'loading')
        return (
            <span className={`${badgeClassName} border-border bg-surface-raised text-muted`}>
                <LoaderCircle aria-hidden="true" className="size-3.5" />
                {t('appUi.hostTable.loading')}
            </span>
        )
    if (view.state === 'unavailable')
        return (
            <output
                title={t('appUi.hostTable.unavailableHint')}
                className={`${badgeClassName} border-border bg-surface-raised text-muted`}
            >
                <TriangleExclamationPoint aria-hidden="true" className="size-3.5" />
                {t('appUi.hostTable.unavailable')}
            </output>
        )
    if (view.state === 'noData')
        return <span className="text-xs text-muted">{t('appUi.hostTable.noData')}</span>
    const tone = view.status && tones[view.status.tone]
    const content = (
        <>
            {view.status && tone ? (
                <span className={`${badgeClassName} ${tone.className}`}>
                    <tone.Icon aria-hidden="true" className="size-3.5" />
                    {view.status.label}
                </span>
            ) : null}
            {view.text ? <span className="text-xs text-ink-soft">{view.text}</span> : null}
            {view.time ? (
                <time dateTime={view.time.value} className="text-xs text-muted">
                    {view.time.label}
                </time>
            ) : null}
            {view.measure ? (
                <span className="font-mono text-xs text-ink-soft">{view.measure}</span>
            ) : null}
        </>
    )
    if (!onOpen) return <div className="grid gap-1.5">{content}</div>
    return (
        <button type="button" className={buttonClassName} onClick={onOpen}>
            <span className="sr-only">{t('appUi.hostTable.open', { name: hostName })}</span>
            {content}
        </button>
    )
}
