import { createContext } from 'react'

import type { RemoteFormDrafts } from '@/lib/AppUi/remote-forms.ts'

/**
 * Unsaved form drafts one view of an app frame hands to the next view of the same frame, for
 * the same session, app, slot and host: after an app update, a reconnect or a retry. A closed
 * dialog takes its drafts with it.
 */
export type AppDraftHandoff = {
    readonly take: () => RemoteFormDrafts | undefined
    readonly keep: (drafts: RemoteFormDrafts) => void
}

export const AppDraftHandoffContext = createContext<AppDraftHandoff | undefined>(undefined)

/** Where one frame keeps the drafts between two of its views, with the identity they belong to. */
export type KeptDrafts = { current: { identity: string; drafts: RemoteFormDrafts } | null }

/**
 * The handoff of one frame identity. A view that goes keeps its drafts under its identity; the
 * next view takes them only for the same identity, once.
 */
export function draftHandoff(identity: string, kept: KeptDrafts): AppDraftHandoff {
    return {
        take() {
            const drafts = kept.current
            kept.current = null
            return drafts?.identity === identity ? drafts.drafts : undefined
        },
        keep(drafts) {
            kept.current = drafts.size > 0 ? { identity, drafts } : null
        },
    }
}
