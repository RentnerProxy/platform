export type AppUiSlot = 'navigation' | 'proxyHostTab' | 'dashboardWidget' | 'search'

export type AppUiSummary = {
    appId: string
    installationId: string
    generation: number
    /** The UI bridge version this generation negotiated, 1.0.0 for one stored without it. */
    uiBridgeVersion: string
    name: string
    slots: AppUiSlot[]
    routes: string[]
    dialogs: string[]
    events: string[]
    /** The manifest keys the user holds, without the app ID, unique and in ASCII order. */
    permissionKeys: string[]
    native?: true
}

type AppUiJson = null | boolean | number | string | AppUiJson[] | AppUiPayload

export type AppUiPayload = { [key: string]: AppUiJson }

export type AppUiProblem = {
    type: string
    title: string
    status: number
    code: string
    requestId: string
}

export type AppUiResult = { ok: true; payload: AppUiPayload } | { ok: false; problem: AppUiProblem }
