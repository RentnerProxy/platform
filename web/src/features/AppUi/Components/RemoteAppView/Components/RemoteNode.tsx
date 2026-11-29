import type { UiKitElement } from '@rentnerproxy/app-contracts'
import { memo, useCallback, useContext, useMemo, type ComponentType, type ReactNode } from 'react'

import type { RemoteUiElementEntry, RemoteUiEvent } from '@/lib/AppUi/remote-tree.ts'
import type { AppUiRemoteEventDetail } from '@/lib/AppUi/session.ts'
import useRemoteUiEntry from '../Hooks/useRemoteUiEntry.ts'
import { RemoteAppViewContext } from '../remoteAppViewContext.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'
import { RemoteActionMenu, RemoteButton } from './RemoteActionElements.tsx'
import {
    RemoteAlert,
    RemoteBadge,
    RemoteDescriptionItem,
    RemoteDescriptionList,
    RemoteMeasure,
    RemoteState,
    RemoteText,
    RemoteTime,
} from './RemoteContentElements.tsx'
import {
    RemoteCard,
    RemoteGrid,
    RemoteNav,
    RemotePageHeader,
    RemoteStack,
} from './RemoteLayoutElements.tsx'
import {
    RemoteDataTable,
    RemoteStatusStrip,
    RemoteTimeSeriesChart,
} from './RemoteDataElements.tsx'
import { RemoteDialog, RemoteTabPanel, RemoteTabs } from './RemoteDialogElements.tsx'
import {
    RemoteNumberField,
    RemoteSelect,
    RemoteTextField,
    RemoteToggle,
} from './RemoteFieldElements.tsx'
import { RemoteForm, RemoteFormActions } from './RemoteFormElements.tsx'

/** The platform component that draws each UI kit element. */
const elements: Record<UiKitElement, ComponentType<RemoteElementProps>> = {
    'ui-stack': RemoteStack,
    'ui-grid': RemoteGrid,
    'ui-card': RemoteCard,
    'ui-page-header': RemotePageHeader,
    'ui-nav': RemoteNav,
    'ui-text': RemoteText,
    'ui-time': RemoteTime,
    'ui-measure': RemoteMeasure,
    'ui-description-list': RemoteDescriptionList,
    'ui-description-item': RemoteDescriptionItem,
    'ui-badge': RemoteBadge,
    'ui-alert': RemoteAlert,
    'ui-state': RemoteState,
    'ui-button': RemoteButton,
    'ui-action-menu': RemoteActionMenu,
    'ui-dialog': RemoteDialog,
    'ui-tabs': RemoteTabs,
    'ui-tab-panel': RemoteTabPanel,
    'ui-form': RemoteForm,
    'ui-form-actions': RemoteFormActions,
    'ui-text-field': RemoteTextField,
    'ui-number-field': RemoteNumberField,
    'ui-toggle': RemoteToggle,
    'ui-select': RemoteSelect,
    'ui-data-table': RemoteDataTable,
    'ui-time-series-chart': RemoteTimeSeriesChart,
    'ui-status-strip': RemoteStatusStrip,
}

function RemoteElement({ entry }: { readonly entry: RemoteUiElementEntry }) {
    const context = useContext(RemoteAppViewContext)
    const onEvent = context?.onEvent
    const { id, listeners } = entry
    const emit = useCallback(
        (event: RemoteUiEvent, detail: AppUiRemoteEventDetail = {}) => {
            if (listeners.includes(event)) onEvent?.(id, event, detail)
        },
        [id, listeners, onEvent],
    )
    const { main, slots } = useMemo(() => {
        const unslotted: ReactNode[] = []
        const slotted = new Map<string, ReactNode[]>()
        for (const child of entry.children) {
            const node = <RemoteNode key={child.id} id={child.id} />
            if (child.slot === undefined) unslotted.push(node)
            else slotted.set(child.slot, [...(slotted.get(child.slot) ?? []), node])
        }
        return {
            main: unslotted.length > 0 ? unslotted : null,
            slots: Object.fromEntries(slotted),
        }
    }, [entry.children])
    const Element = elements[entry.element]
    return (
        <Element entry={entry} slots={slots} emit={emit}>
            {main}
        </Element>
    )
}

/** One node of the app's tree; it renders again only when its own entry changes. */
export const RemoteNode = memo(function RemoteNode({ id }: { readonly id: string }) {
    const entry = useRemoteUiEntry(id)
    if (entry?.type === 'element') return <RemoteElement entry={entry} />
    return entry?.type === 'text' ? entry.data : null
})
