import type { AppUiApiRequest, AppUiDialogRequest } from '@/lib/AppUi/bridge.ts'
import type { AppUiResult, AppUiSlot, AppUiSummary } from '@/lib/AppUi/contract.ts'
import type { AppUiRevocation } from '@/lib/AppUi/session.ts'

/** A document the platform opened for an app frame, with the nonce in its URL fragment. */
export interface AppFrameSource {
    readonly nonce: string
    readonly url: string
}

/**
 * One open app frame and its bridge session. The caller decides how operations, dialogs and the
 * end of the session are handled, so the same frame serves the platform, the dev host and tests.
 */
export interface AppFrameViewProps {
    readonly app: AppUiSummary
    readonly source: AppFrameSource
    readonly slot: AppUiSlot | undefined
    readonly hostActionId?: string | undefined
    readonly route: string
    readonly fill: boolean | undefined
    readonly theme: 'light' | 'dark'
    readonly onNavigate: (route: string) => void
    readonly onDisconnect: (reason: Exclude<AppUiRevocation, 'unmounted'>) => void
    readonly onApiRequest: (request: AppUiApiRequest, signal: AbortSignal) => Promise<AppUiResult>
    readonly onDialog: (
        request: AppUiDialogRequest,
        settle: (outcome: 'confirmed' | 'cancelled') => void,
    ) => void
    /** The session ended, for any reason; open dialogs of this frame should close. */
    readonly onEnded?: (() => void) | undefined
}
