import {
    CheckCircle2,
    CircleHelp,
    Clock3,
    Info,
    PauseCircle,
    TriangleExclamationPoint,
    XCircle,
    type LucideIcon,
} from 'lucide-react'

import type { AppUiHostCellTone, AppUiHostCellUnit } from '@/lib/AppUi/contract.ts'

/** A status tone an app may name; the platform decides how it looks. */
export type AppUiTone = AppUiHostCellTone | 'info'

export const appUiBadgeClassName =
    'inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-1 text-xs font-bold'

/** Badge colours and icons per tone, matching the platform's own status badges. */
export const appUiTones: Record<AppUiTone, { readonly className: string; readonly Icon: LucideIcon }> =
    {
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
        info: { className: 'border-info-text/20 bg-info-bg text-info-text', Icon: Info },
        neutral: { className: 'border-border bg-surface-raised text-muted', Icon: CircleHelp },
        paused: { className: 'border-border bg-surface-raised text-muted', Icon: PauseCircle },
        stale: { className: 'border-border bg-surface-raised text-muted', Icon: Clock3 },
    }

/** How a measure an app reports is formatted for the user's locale. */
export const appUiMeasureFormats: Record<AppUiHostCellUnit, Intl.NumberFormatOptions> = {
    ms: { style: 'unit', unit: 'millisecond', unitDisplay: 'short' },
    s: { style: 'unit', unit: 'second', unitDisplay: 'short' },
    percent: { style: 'unit', unit: 'percent', unitDisplay: 'short' },
    count: {},
}
