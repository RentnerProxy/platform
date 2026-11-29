/** What an app's root dialog asks of the platform dialog it is drawn in. */
export interface AppDialogChrome {
    readonly heading: string
    readonly description?: string | undefined
    readonly navigation: boolean
    readonly footer: boolean
    /** Unsaved or unanswered form changes keep the dialog open. */
    readonly closeDisabled: boolean
    /** Tells the app the user closed the dialog. */
    readonly onClose: () => void
}

export interface AppDialogSurface {
    readonly setChrome: (chrome: AppDialogChrome | null) => void
    readonly navigation: HTMLElement | null
    readonly footer: HTMLElement | null
    readonly close: () => void
}
