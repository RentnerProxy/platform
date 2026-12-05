import type {
    APP_EXTENSION_ICONS,
    APP_HOST_CELL_TONES,
    APP_HOST_CELL_UNITS,
} from '@/config/app-extensions.config.ts'
import type { NavigationGroupId } from '@/config/Types/navigation-config.types.ts'
import type { AppUiPlatformView, NativeAppText } from './native-presentation.ts'

export type AppUiSlot = 'navigation' | 'proxyHostTab' | 'dashboardWidget' | 'search'

export type AppUiIcon = (typeof APP_EXTENSION_ICONS)[number]

/** A page an app adds to the navigation; the platform owns its frame, group and icon. */
export type AppUiPage = {
    id: string
    route: string
    title: NativeAppText
    group: NavigationGroupId
    icon: AppUiIcon
    /** A built-in view unlocked by the current operator's permissions and app grant. */
    platformView?: AppUiPlatformView
}

/** A column an app adds to the proxy host table; `action` opens that row action from a cell. */
export type AppUiHostColumn = {
    id: string
    title: NativeAppText
    action?: string
}

/** A row action an app adds to the proxy host table; it opens the app's `route` for the host. */
export type AppUiHostAction = {
    id: string
    title: NativeAppText
    route: string
}

export type AppUiHostCellTone = (typeof APP_HOST_CELL_TONES)[number]
export type AppUiHostCellUnit = (typeof APP_HOST_CELL_UNITS)[number]

/** One host's value in an app column, drawn with platform components. */
export type AppUiHostCell = {
    status?: { tone: AppUiHostCellTone; label: NativeAppText }
    text?: string
    /** An ISO 8601 instant, shown in the user's locale. */
    time?: string
    measure?: { value: number; unit: AppUiHostCellUnit }
}

export type AppUiHostColumnData =
    | { id: string; status: 'available'; cells: Record<string, AppUiHostCell> }
    | { id: string; status: 'unavailable' }

/** One app's answer for the visible hosts: the hosts its grants cover and its column cells. */
export type AppUiHostTable = {
    installationId: string
    generation: number
    coveredHostIds: string[]
    ownedHostIds?: string[]
    columns: AppUiHostColumnData[]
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
    /** Entry routes blocked in standalone pages and other app surfaces. */
    deniedRoutes?: string[]
    /** Route denials for host action dialogs, when they differ from deniedRoutes. */
    deniedHostActionRoutes?: string[]
    /** The proxy host table columns this user may see. */
    hostColumns: AppUiHostColumn[]
    /** The proxy host row actions this user may open. */
    hostActions: AppUiHostAction[]
}

export type AppUiPlatformBinding = Pick<AppUiSummary, 'installationId' | 'generation'> & {
    readonly route: string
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
