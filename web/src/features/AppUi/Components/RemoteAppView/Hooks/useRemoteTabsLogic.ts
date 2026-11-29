import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useMemo, useState } from 'react'

import type { RemoteUiElementEntry } from '@/lib/AppUi/remote-tree.ts'
import type { RemoteElementProps, RemoteTabsLogicResult } from '../Types/remote-app-view.types.ts'
import useRemoteProperties from './useRemoteProperties.ts'
import { useRemoteAppView, useRemoteChildEntries } from './useRemoteUiEntry.ts'

/**
 * The tab selection stays in the platform, so a click switches at once and the app only hears of
 * it. A new `value` from the app selects that tab; a selection that names no enabled tab falls
 * back to the first enabled one.
 */
export default function useRemoteTabsLogic(
    entry: RemoteUiElementEntry,
    emit: RemoteElementProps['emit'],
): RemoteTabsLogicResult {
    const { idPrefix } = useRemoteAppView()
    const { value } = useRemoteProperties(uiKitCatalog['ui-tabs'].properties, entry)
    const children = useRemoteChildEntries(entry.children)
    const items = useMemo(
        () =>
            children.flatMap((child) => {
                if (child?.type !== 'element' || child.element !== 'ui-tab-panel') return []
                const panel = uiKitCatalog['ui-tab-panel'].properties.parse(child.properties)
                return [
                    {
                        id: panel.value,
                        label: panel.label,
                        invalid: panel.invalid === true,
                        disabled: panel.disabled === true,
                    },
                ]
            }),
        [children],
    )
    const [chosen, setChosen] = useState(value)
    const [requested, setRequested] = useState(value)
    if (requested !== value) {
        setRequested(value)
        setChosen(value)
    }
    const selected = items.some((item) => item.id === chosen && !item.disabled)
        ? chosen
        : (items.find((item) => !item.disabled)?.id ?? chosen)

    return {
        state: { idPrefix: `${idPrefix}-tabs-${entry.id}`, selected, items },
        handler: {
            handleChange(next) {
                if (next === selected) return
                setChosen(next)
                emit('change', { value: next })
            },
        },
    }
}
