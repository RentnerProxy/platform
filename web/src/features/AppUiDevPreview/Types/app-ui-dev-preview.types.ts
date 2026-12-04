import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import type { AppFrameViewProps } from '@/features/AppUi/Types/app-frame-view.types.ts'
import type { AppUiDevPreviewSearch } from '../validation.ts'

export interface AppUiDevPreviewStatus {
    /** The absolute folder of the app's built UI, or null when the preview is off. */
    readonly directory: string | null
    /** The app's local dev host for operations, or null when operations are unavailable. */
    readonly api: string | null
    readonly documentPath: string | null
}

export interface AppUiDevPreviewPageProps {
    readonly search: AppUiDevPreviewSearch
    readonly onSearchChange: (search: AppUiDevPreviewSearch) => void
}

export interface AppUiDevPreviewSettingsProps {
    readonly draft: AppUiDevPreviewSearch
    readonly onDraftChange: (draft: AppUiDevPreviewSearch) => void
    readonly onApply: () => void
}

export interface AppUiDevPreviewLogicResult {
    readonly state: {
        readonly status: AppUiDevPreviewStatus | undefined
        /** The status could not be read; the page offers to read it again. */
        readonly statusError: boolean
        readonly draft: AppUiDevPreviewSearch
        readonly app: AppUiSummary
        readonly mount: number
        readonly ended: string | undefined
        readonly dialogOpen: boolean
        readonly frame: Omit<AppFrameViewProps, 'fill' | 'slot'> | undefined
    }
    readonly setter: {
        readonly setDraft: (draft: AppUiDevPreviewSearch) => void
    }
    readonly handler: {
        readonly handleApply: () => void
        readonly handleRetryStatus: () => void
        readonly handleReload: () => void
        readonly handleDialogOpenChange: (open: boolean) => void
    }
}
