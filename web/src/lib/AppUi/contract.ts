import type { APP_EXTENSION_ICONS } from '@/config/app-extensions.config.ts'
import type { NavigationGroupId } from '@/config/Types/navigation-config.types.ts'
import type { NativeAppText } from './native-presentation.ts'

export type AppUiSlot = 'navigation' | 'proxyHostTab' | 'dashboardWidget' | 'search'

export type AppUiIcon = (typeof APP_EXTENSION_ICONS)[number]

/** A page an app adds to the navigation; the platform owns its frame, group and icon. */
export type AppUiPage = {
    id: string
    route: string
    title: NativeAppText
    group: NavigationGroupId
    icon: AppUiIcon
}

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
    /** The extension catalog version the app targets; absent for an app that declares slots only. */
    extensionCatalog?: string
    /**
     * The pages this user may open, in declaration order. A slot-only app with the `navigation`
     * slot has one page in the apps group, as before extensions existed.
     */
    pages: AppUiPage[]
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
