import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useMemo } from 'react'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import ContentState from '@/shared/Management/ContentState.tsx'
import { appUiBadgeClassName, appUiMeasureFormats, appUiTones } from '../../../appUiPresentation.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'
import RemoteUiIcon from './RemoteUiIcon.tsx'
import AppContentSkeleton from '../../AppContentSkeleton.tsx'

const textTones = {
    default: 'text-ink-soft',
    muted: 'text-muted',
    positive: 'text-success-text',
    negative: 'text-danger-text',
} as const
const timeFormats: Record<'datetime' | 'date' | 'time', Intl.DateTimeFormatOptions> = {
    datetime: { dateStyle: 'short', timeStyle: 'medium' },
    date: { dateStyle: 'medium' },
    time: { timeStyle: 'medium' },
}
const alertTones = {
    info: { className: 'border-info-text/20 bg-info-bg text-info-text', tone: 'info' },
    positive: {
        className: 'border-success-text/20 bg-success-bg text-success-text',
        tone: 'positive',
    },
    warning: {
        className: 'border-warning-text/20 bg-warning-bg text-warning-text',
        tone: 'warning',
    },
    negative: {
        className: 'border-danger-text/20 bg-danger-bg text-danger-text',
        tone: 'negative',
    },
} as const

export function RemoteText({ entry, children }: RemoteElementProps) {
    const { tone, size, weight, mono } = useRemoteProperties(
        uiKitCatalog['ui-text'].properties,
        entry,
    )
    return (
        <span
            className={`min-w-0 break-words ${textTones[tone ?? 'default']} ${size === 'md' ? 'text-base' : 'text-sm'} ${weight === 'bold' ? 'font-bold' : ''} ${mono ? 'font-mono' : ''}`}
        >
            {children}
        </span>
    )
}

export function RemoteTime({ entry }: RemoteElementProps) {
    const { value, format } = useRemoteProperties(uiKitCatalog['ui-time'].properties, entry)
    const { locale } = useTranslationStore()
    const label = useMemo(
        () =>
            new Intl.DateTimeFormat(locale, timeFormats[format ?? 'datetime']).format(
                new Date(value),
            ),
        [format, locale, value],
    )
    return <time dateTime={value}>{label}</time>
}

export function RemoteMeasure({ entry }: RemoteElementProps) {
    const { value, unit } = useRemoteProperties(uiKitCatalog['ui-measure'].properties, entry)
    const { locale } = useTranslationStore()
    const label = useMemo(
        () => new Intl.NumberFormat(locale, appUiMeasureFormats[unit]).format(value),
        [locale, unit, value],
    )
    return <span className="font-mono">{label}</span>
}

export function RemoteDescriptionList({ entry, children }: RemoteElementProps) {
    const { columns } = useRemoteProperties(uiKitCatalog['ui-description-list'].properties, entry)
    return (
        <dl
            className={`m-0 grid min-w-0 gap-x-6 gap-y-3 ${columns === 2 ? '@xl:grid-cols-2' : ''}`}
        >
            {children}
        </dl>
    )
}

export function RemoteDescriptionItem({ entry, children }: RemoteElementProps) {
    const { label, mono } = useRemoteProperties(
        uiKitCatalog['ui-description-item'].properties,
        entry,
    )
    return (
        <div className="grid min-w-0 gap-1">
            <dt className="text-xs font-bold text-muted">{label}</dt>
            <dd
                className={`m-0 flex min-w-0 flex-wrap items-center gap-2 text-sm break-words text-ink-soft ${mono ? 'font-mono' : ''}`}
            >
                {children}
            </dd>
        </div>
    )
}

export function RemoteBadge({ entry }: RemoteElementProps) {
    const { tone, label, icon, httpStatus } = useRemoteProperties(
        uiKitCatalog['ui-badge'].properties,
        entry,
    )
    const style = appUiTones[tone]
    return (
        <span className={`${appUiBadgeClassName} ${style.className}`}>
            {icon === 'auto' ? <style.Icon aria-hidden="true" className="size-3.5" /> : null}
            {icon && icon !== 'auto' ? <RemoteUiIcon icon={icon} className="size-3.5" /> : null}
            {label}
            {httpStatus === undefined ? null : <span className="font-mono">{httpStatus}</span>}
        </span>
    )
}

export function RemoteAlert({ entry, children }: RemoteElementProps) {
    const { tone, heading } = useRemoteProperties(uiKitCatalog['ui-alert'].properties, entry)
    const style = alertTones[tone]
    const { Icon } = appUiTones[style.tone]
    return (
        <div
            role={tone === 'negative' || tone === 'warning' ? 'alert' : 'status'}
            className={`flex min-w-0 gap-3 rounded-xl border p-4 text-sm leading-[1.5] ${style.className}`}
        >
            <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <div className="grid min-w-0 gap-1">
                {heading ? <p className="m-0 font-bold">{heading}</p> : null}
                <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
            </div>
        </div>
    )
}

export function RemoteState({ entry, children }: RemoteElementProps) {
    const { kind, heading, description } = useRemoteProperties(
        uiKitCatalog['ui-state'].properties,
        entry,
    )
    const { t } = useTranslationStore()
    // A loading app shows the shape of content, like the platform while the app starts; its
    // heading and description stay for assistive technology.
    if (kind === 'loading')
        return (
            <>
                <AppContentSkeleton
                    label={[heading ?? t('appUi.remote.states.loading'), description]
                        .filter(Boolean)
                        .join(' ')}
                />
                {children}
            </>
        )
    return (
        <ContentState
            title={heading ?? t(`appUi.remote.states.${kind}`)}
            description={description}
            action={children}
        />
    )
}
