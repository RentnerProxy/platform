import type { uiKitIcons } from '@rentnerproxy/app-contracts'

import { APP_EXTENSION_ICONS } from '@/config/app-extensions.config.ts'
import type { AppUiIcon } from '@/lib/AppUi/contract.ts'
import { appUiTones, type AppUiTone } from '../../../appUiPresentation.ts'
import AppExtensionIcon from '../../AppExtensionIcon.tsx'

type UiKitIcon = (typeof uiKitIcons)[number]

const statusTones = new Map<string, AppUiTone>([
    ['status-positive', 'positive'],
    ['status-negative', 'negative'],
    ['status-warning', 'warning'],
    ['status-info', 'info'],
    ['status-unknown', 'neutral'],
    ['status-paused', 'paused'],
    ['status-stale', 'stale'],
])

function isExtensionIcon(icon: string): icon is AppUiIcon {
    return APP_EXTENSION_ICONS.some((known) => known === icon)
}

/** A UI kit icon from the platform set: a status icon of a tone or an extension icon. */
export default function RemoteUiIcon({
    icon,
    className,
}: {
    readonly icon: UiKitIcon
    readonly className?: string
}) {
    const tone = statusTones.get(icon)
    if (tone) {
        const { Icon } = appUiTones[tone]
        return <Icon aria-hidden="true" className={className} strokeWidth={1.8} />
    }
    if (!isExtensionIcon(icon)) return null
    return <AppExtensionIcon icon={icon} {...(className ? { className } : {})} />
}
