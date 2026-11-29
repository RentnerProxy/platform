import type { KeyboardEvent } from 'react'

import type { TabsLogicResult, TabsProps } from '../Types/tabs.types.ts'

const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'] as const

/**
 * Arrow keys move between tabs and wrap around; Home and End jump to the first and last tab.
 * Disabled tabs are skipped.
 */
export default function useTabsLogic({
    idPrefix,
    items,
    onChange,
}: Pick<TabsProps, 'idPrefix' | 'items' | 'onChange'>): TabsLogicResult {
    return {
        handler: {
            handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
                const key = keys.find((candidate) => candidate === event.key)
                if (!key) return
                const enabled = items.flatMap((item, position) =>
                    item.disabled ? [] : [position],
                )
                const current = enabled.indexOf(index)
                const last = enabled.length - 1
                const target = {
                    ArrowRight: current === last ? 0 : current + 1,
                    ArrowLeft: current <= 0 ? last : current - 1,
                    Home: 0,
                    End: last,
                }[key]
                const next = items[enabled[target] ?? -1]
                if (!next) return
                event.preventDefault()
                onChange(next.id)
                document.getElementById(`${idPrefix}-tab-${next.id}`)?.focus()
            },
        },
    }
}
