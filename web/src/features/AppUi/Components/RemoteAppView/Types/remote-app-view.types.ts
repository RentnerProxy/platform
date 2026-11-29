import type { ReactNode } from 'react'

import type { RemoteFormStore } from '@/lib/AppUi/remote-forms.ts'
import type { RemoteUiElementEntry, RemoteUiEvent, RemoteUiStore } from '@/lib/AppUi/remote-tree.ts'
import type { AppUiRemoteEventDetail } from '@/lib/AppUi/session.ts'

/** Sends an event of one node to the app; the host only sends events the node listens to. */
export type RemoteUiEmit = (
    node: string,
    event: RemoteUiEvent,
    detail: AppUiRemoteEventDetail,
) => void

export interface RemoteAppViewProps {
    readonly store: RemoteUiStore
    readonly onEvent: RemoteUiEmit
    /** Fill the height of a fixed-height container, such as a dialog body. */
    readonly fill?: boolean | undefined
}

export interface RemoteAppViewContextValue {
    readonly store: RemoteUiStore
    readonly forms: RemoteFormStore
    readonly onEvent: RemoteUiEmit
    /** Prefixes the DOM IDs of this view, so two drawn apps never share one. */
    readonly idPrefix: string
}

/** The dialog an element sits in: its form scope, how to close it and where its tabs draw panels. */
export interface RemoteDialogContextValue {
    readonly scope: string
    readonly requestClose: () => void
    readonly body: HTMLElement | null
}

export interface RemoteTabsContextValue {
    readonly idPrefix: string
    readonly selected: string
}

/** What every UI kit element component receives from the generic node renderer. */
export interface RemoteElementProps {
    readonly entry: RemoteUiElementEntry
    /** The drawn children without a slot, in the app's order. */
    readonly children: ReactNode
    /** The drawn children of each named slot. */
    readonly slots: Readonly<Record<string, ReactNode>>
    readonly emit: (event: RemoteUiEvent, detail?: AppUiRemoteEventDetail) => void
}

export interface RemoteButtonLogicResult {
    readonly state: { readonly confirming: boolean }
    readonly handler: {
        readonly handlePress: () => void
        readonly handleConfirm: () => void
        readonly handleConfirmOpenChange: (open: boolean) => void
    }
}

export interface RemoteTabsLogicResult {
    readonly state: {
        readonly idPrefix: string
        readonly selected: string
        readonly items: readonly {
            readonly id: string
            readonly label: string
            readonly invalid: boolean
            readonly disabled: boolean
        }[]
    }
    readonly handler: { readonly handleChange: (value: string) => void }
}

export interface RemoteFieldBinding<Value> {
    readonly value: Value
    readonly setValue: (value: Value) => void
    /** Saves the field's form, as Enter does in a single-line field of a native form. */
    readonly submit: () => void
    readonly readOnly: boolean
    readonly disabled: boolean
    readonly id: string
}
