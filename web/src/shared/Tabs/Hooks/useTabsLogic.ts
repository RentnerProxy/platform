import type { KeyboardEvent } from 'react'

import type { TabsLogicResult, TabsProps } from '../Types/tabs.types.ts'

const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'] as const

/** Arrow keys move between tabs and wrap around; Home and End jump to the first and last tab. */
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
                const last = items.length - 1
                const target = {
                    ArrowRight: index === last ? 0 : index + 1,
                    ArrowLeft: index === 0 ? last : index - 1,
                    Home: 0,
                    End: last,
                }[key]
                const next = items[target]
                if (!next) return
                event.preventDefault()
                onChange(next.id)
                document.getElementById(`${idPrefix}-tab-${next.id}`)?.focus()
            },
        },
    }
}
