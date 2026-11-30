import { LoaderCircle, TriangleExclamationPoint } from 'lucide-react'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { appUiBadgeClassName as badgeClassName, appUiTones as tones } from '../appUiPresentation.ts'
import useOpenIntent from '../Hooks/useOpenIntent.ts'
import type { AppHostTableCellProps } from '../Types/app-host-table.types.ts'

const buttonClassName =
    'grid cursor-pointer gap-1.5 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-ring'

/** One app cell drawn with platform badges; it opens the app's row action when it has one. */
export default function AppHostTableCell({
    view,
    hostName,
    onOpen,
    onIntent,
}: AppHostTableCellProps) {
    const { t } = useTranslationStore()
    const intent = useOpenIntent(onIntent)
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
        <button type="button" className={buttonClassName} onClick={onOpen} {...intent}>
            <span className="sr-only">{t('appUi.hostTable.open', { name: hostName })}</span>
            {content}
        </button>
    )
}
