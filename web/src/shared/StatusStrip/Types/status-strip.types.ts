import type { ReactNode } from 'react'

export type StatusStripTone = 'positive' | 'negative' | 'warning' | 'info' | 'neutral'

export interface StatusStripItem {
    readonly id: string
    readonly tone: StatusStripTone
    /** Read to screen readers, such as the time and state of a check. */
    readonly label: string
    readonly tooltip: ReactNode
}

/** A slot without an entry yet, such as a check that has not run. */
export interface StatusStripGap {
    readonly id: string
    readonly gap: true
}

export interface StatusStripProps {
    readonly label: string
    readonly gapLabel: string
    /** Ordered from oldest to newest. */
    readonly slots: readonly (StatusStripItem | StatusStripGap)[]
}
