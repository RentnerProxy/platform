import type { NavigationGroupId } from '@/config/Types/navigation-config.types.ts'
import type { AppUiIcon } from '@/lib/AppUi/contract.ts'
import type { NativeAppText } from '@/lib/AppUi/native-presentation.ts'
import type { ApplicationNavigationItem } from '../../../Types/application-shell.types.ts'

/** One page an installed app adds to a navigation group. */
export interface ApplicationNavigationAppPage {
    readonly key: string
    readonly installationId: string
    /** Undefined for the app's default route, so the link keeps the app's base path. */
    readonly routeId: string | undefined
    readonly title: NativeAppText
    readonly icon: AppUiIcon
    /** Matches the route exactly when the app has several pages, otherwise any of its routes. */
    readonly exact: boolean
    readonly active: boolean
}

export interface ApplicationNavigationLogicResult {
    readonly state: {
        readonly groups: readonly {
            readonly id: NavigationGroupId
            readonly items: readonly ApplicationNavigationItem[]
            readonly appPages: readonly ApplicationNavigationAppPage[]
        }[]
        readonly activeGroupId: NavigationGroupId | undefined
        readonly expandedGroupIds: ReadonlySet<NavigationGroupId>
        readonly instanceId: string
    }
    readonly handler: { readonly toggleGroup: (id: NavigationGroupId) => void }
}
