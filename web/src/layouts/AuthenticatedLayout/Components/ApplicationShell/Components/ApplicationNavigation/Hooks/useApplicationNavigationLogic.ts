import type {
    ApplicationNavigationAppPage,
    ApplicationNavigationLogicResult,
} from '../Types/application-navigation.types.ts'
import { useRouterState } from '@tanstack/react-router'
import { useId, useState } from 'react'

import { NAVIGATION_GROUP_IDS } from '@/config/navigation.config.ts'
import { useAppUi } from '@/features/AppUi/AppUiProvider.tsx'
import { appUiDefaultRoute } from '@/lib/AppUi/bridge.ts'
import { parseStoredNavigationGroupPreferences } from '@/lib/Navigation/navigationPreferences.ts'
import type { NavigationGroupId } from '@/config/Types/navigation-config.types.ts'

import type {
    ApplicationNavigationItem,
    ApplicationNavigationProps,
} from '../../../Types/application-shell.types.ts'

const navigationGroups = [
    {
        id: 'operations',
        paths: [
            '/',
            '/proxy-hosts',
            '/redirect-hosts',
            '/certificates',
            '/operations',
            '/providers',
            '/ddns',
            '/docker-discovery',
        ],
    },
    {
        id: 'security',
        paths: ['/identity-providers', '/access-policies', '/security', '/crowdsec'],
    },
    {
        id: 'administration',
        paths: ['/users', '/roles'],
    },
    {
        id: 'apps',
        paths: ['/app-catalog'],
    },
    {
        id: 'records',
        paths: ['/audit-logs', '/proxy-access-logs', '/backups', '/migration', '/npm-import'],
    },
] as const satisfies readonly {
    readonly id: NavigationGroupId
    readonly paths: readonly ApplicationNavigationItem['to'][]
}[]

export default function useApplicationNavigationLogic(
    items: readonly ApplicationNavigationItem[],
    groupPreferences: ApplicationNavigationProps['groupPreferences'] = {},
    onGroupChange?: ApplicationNavigationProps['onGroupChange'],
): ApplicationNavigationLogicResult {
    const pathname = useRouterState({ select: (state) => state.location.pathname })
    const instanceId = useId()
    const apps = useAppUi()?.apps ?? []
    const appPages = apps.flatMap((app) => {
        const basePath = `/apps/${encodeURIComponent(app.installationId)}`
        const inApp = pathname === basePath || pathname.startsWith(`${basePath}/`)
        const defaultRoute = appUiDefaultRoute(app)
        const currentRoute = pathname.slice(basePath.length + 1).split('/')[0] || defaultRoute
        // A route the app declares but offers no page for keeps its first page highlighted.
        const activeRoute = app.pages.some((page) => page.route === currentRoute)
            ? currentRoute
            : app.pages[0]?.route
        return app.pages.map(
            (page): { group: NavigationGroupId; page: ApplicationNavigationAppPage } => ({
                group: page.group,
                page: {
                    key: `${app.installationId}:${page.id}`,
                    installationId: app.installationId,
                    routeId: page.route === defaultRoute ? undefined : page.route,
                    title: page.title,
                    icon: page.icon,
                    exact: app.pages.length > 1,
                    active: inApp && page.route === activeRoute,
                },
            }),
        )
    })
    const groups = navigationGroups
        .map((group) => ({
            id: group.id,
            items: group.paths.flatMap((path) => {
                const item = items.find((candidate) => candidate.to === path)
                return item ? [item] : []
            }),
            appPages: appPages.flatMap((entry) => (entry.group === group.id ? [entry.page] : [])),
        }))
        .filter((group) => group.items.length > 0 || group.appPages.length > 0)
    const activeGroupId = groups.find(
        (group) =>
            group.items.some(
                (item) =>
                    pathname === item.to || (item.to !== '/' && pathname.startsWith(`${item.to}/`)),
            ) || group.appPages.some((page) => page.active),
    )?.id
    const [expandedState, setExpandedState] = useState<{
        readonly pathname: string
        readonly activeGroupId: NavigationGroupId | undefined
        readonly ids: ReadonlySet<NavigationGroupId>
    }>(() => ({ pathname, activeGroupId, ids: new Set([activeGroupId ?? 'operations']) }))
    const defaultExpandedGroupIds =
        activeGroupId &&
        (expandedState.pathname !== pathname || expandedState.activeGroupId !== activeGroupId)
            ? new Set([...expandedState.ids, activeGroupId])
            : expandedState.ids
    const preferences = parseStoredNavigationGroupPreferences(groupPreferences)
    const expandedGroupIds = new Set(defaultExpandedGroupIds)
    for (const groupId of NAVIGATION_GROUP_IDS) {
        if (preferences[groupId] === true) expandedGroupIds.add(groupId)
        else if (preferences[groupId] === false) expandedGroupIds.delete(groupId)
    }

    return {
        state: {
            groups,
            activeGroupId,
            expandedGroupIds,
            instanceId,
        },
        handler: {
            toggleGroup(id: NavigationGroupId) {
                if (onGroupChange) {
                    onGroupChange({ groupId: id, expanded: !expandedGroupIds.has(id) })
                    return
                }
                setExpandedState((current) => {
                    const next = new Set(current.ids)
                    if (
                        activeGroupId &&
                        (current.pathname !== pathname || current.activeGroupId !== activeGroupId)
                    ) {
                        next.add(activeGroupId)
                    }
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    return { pathname, activeGroupId, ids: next }
                })
            },
        },
    }
}
