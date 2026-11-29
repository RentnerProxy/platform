import type { KeyboardEvent } from 'react'

export interface TabItem {
    readonly id: string
    readonly label: string
    readonly invalid?: boolean | undefined
    readonly disabled?: boolean | undefined
}

export interface TabsProps {
    /** Prefixes the tab IDs (`<prefix>-tab-<id>`) and the panel IDs they control (`<prefix>-panel-<id>`). */
    readonly idPrefix: string
    readonly label: string
    readonly items: readonly TabItem[]
    readonly value: string
    readonly onChange: (id: string) => void
    readonly disabled?: boolean | undefined
    /** `bordered` for dialogs whose tabs sit in a form, `plain` for dialog navigation strips. */
    readonly variant?: 'bordered' | 'plain' | undefined
    /** Read to screen readers when any tab is invalid. */
    readonly invalidLabel?: string | undefined
}

export interface TabsLogicResult {
    readonly handler: {
        readonly handleKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void
    }
}
