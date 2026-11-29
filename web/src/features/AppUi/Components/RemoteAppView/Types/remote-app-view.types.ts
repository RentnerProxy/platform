import type { ReactNode } from 'react'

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
    readonly onEvent: RemoteUiEmit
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
