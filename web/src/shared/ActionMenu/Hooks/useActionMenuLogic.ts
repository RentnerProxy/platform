import { useMemo, useState } from 'react'
import { flushSync } from 'react-dom'

import type { ActionMenuItem, ActionMenuLogicResult } from '../Types/action-menu.types.ts'

export default function useActionMenuLogic(
    items: readonly ActionMenuItem[],
    onOpenChange?: (open: boolean) => void,
): ActionMenuLogicResult {
    const [open, setOpen] = useState(false)
    const menuItems = useMemo(
        () =>
            items.map((item) => ({
                id: item.id,
                label: item.label,
                ...(item.description ? { description: item.description } : {}),
                ...(item.disabled ? { disabled: true } : {}),
                ...(item.destructive ? { danger: true } : {}),
            })),
        [items],
    )

    return {
        state: { open, items: menuItems },
        handler: {
            handleOpenChange: (next) => {
                setOpen(next)
                onOpenChange?.(next)
            },
            handleItemIntent: (event) => {
                const { target, relatedTarget } = event
                if (!(target instanceof Element)) return

                const entry = target.closest('[data-menu-item-id]')
                if (!entry || (relatedTarget instanceof Node && entry.contains(relatedTarget)))
                    return
                // A new hover moves focus. Renew the intent directly if focus is already there.
                if (
                    'pointerType' in event &&
                    (event.pointerType === 'touch' || entry.ownerDocument.activeElement !== entry)
                )
                    return

                const id = entry.getAttribute('data-menu-item-id')
                const item = items.find((candidate) => candidate.id === id)
                if (item && !item.disabled) item.onIntent?.()
            },
            handleAction: (id) => {
                const item = items.find((candidate) => candidate.id === id)
                if (!item || item.disabled) return

                // Restore the trigger before an action opens another focus scope.
                flushSync(() => setOpen(false))
                item.onSelect()
            },
        },
    }
}
