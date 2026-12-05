import { describe, expect, test } from 'bun:test'
import { appUiExtensions, type AppExtensionSource } from '@/lib/AppUi/extensions.ts'
import { appPageRoute } from '@/lib/AppUi/page-access.ts'

const page = (route: string) => ({
    id: route,
    route,
    title: route,
    group: 'operations' as const,
    icon: 'activity' as const,
})

describe('app page routes', () => {
    const extended = {
        extensionCatalog: '1.0.0',
        routes: ['overview', 'checks', 'details'],
        slots: [],
        pages: [page('checks')],
        deniedRoutes: ['overview'],
    }

    test('an app with extensions opens at the first page the user may open', () => {
        const app = { ...extended, pages: [page('checks'), page('overview')], deniedRoutes: [] }
        expect(appPageRoute(app, undefined, undefined)).toEqual({
            route: 'checks',
            slot: 'navigation',
        })
        expect(appPageRoute(app, 'overview', undefined)?.route).toBe('overview')
        // Other routes of the app stay reachable from inside its pages.
        expect(appPageRoute(extended, 'details', undefined)?.route).toBe('details')
    })

    test('a Platform view only opens on its authorized navigation route', () => {
        const app = {
            ...extended,
            pages: [{ ...page('checks'), platformView: 'docker-discovery' as const }],
        }
        expect(appPageRoute(app, undefined, undefined)).toEqual({
            route: 'checks',
            slot: 'navigation',
            platformView: 'docker-discovery',
        })
        expect(appPageRoute(app, 'details', undefined)).toEqual({
            route: 'details',
            slot: 'navigation',
        })
        expect(appPageRoute(app, 'checks', 'search')).toBeUndefined()
        expect(
            appPageRoute({ ...app, deniedRoutes: ['checks'] }, 'checks', undefined),
        ).toBeUndefined()
    })

    test('a refused host action stays closed when its route is requested as an app page', () => {
        const source = {
            name: 'Watcher',
            routes: ['checks', 'host-settings'],
            slots: [],
            permissionKeys: ['configure'],
            extensions: {
                version: '1.0.0',
                extensions: [
                    {
                        target: 'app.page',
                        id: 'checks',
                        title: 'Checks',
                        entry: 'checks',
                        navigation: { group: 'operations', icon: 'activity' },
                    },
                    {
                        target: 'proxyHosts.table.rowAction',
                        id: 'configure',
                        title: 'Configure',
                        entry: 'host-settings',
                        permission: 'configure',
                    },
                ],
            },
        } satisfies AppExtensionSource
        const app = { ...source, ...appUiExtensions(source, []) }
        expect(appPageRoute(app, undefined, undefined)?.route).toBe('checks')
        expect(appPageRoute(app, 'host-settings', undefined)).toBeUndefined()
    })

    test('a page the user may not open stays closed when typed into the URL', () => {
        expect(appPageRoute(extended, 'overview', undefined)).toBeUndefined()
        expect(appPageRoute(extended, 'unknown', undefined)).toBeUndefined()
    })

    test('an app with extensions but no page the user may open, or a search slot, opens nothing', () => {
        expect(appPageRoute({ ...extended, pages: [] }, 'checks', undefined)).toBeUndefined()
        expect(appPageRoute(extended, 'checks', 'search')).toBeUndefined()
    })

    test('a slot-only app keeps its navigation and search slots', () => {
        const slotOnly = {
            routes: ['overview', 'search'],
            slots: ['navigation' as const, 'search' as const],
            pages: [page('overview')],
        }
        expect(appPageRoute(slotOnly, undefined, undefined)).toEqual({
            route: 'overview',
            slot: 'navigation',
        })
        expect(appPageRoute(slotOnly, 'search', 'search')).toEqual({
            route: 'search',
            slot: 'search',
        })
        expect(
            appPageRoute({ ...slotOnly, slots: ['navigation'] }, 'search', 'search'),
        ).toBeUndefined()
        const searchOnly = { ...slotOnly, slots: ['search' as const], pages: [] }
        expect(appPageRoute(searchOnly, undefined, undefined)).toBeUndefined()
        expect(appPageRoute(searchOnly, 'overview', undefined)).toBeUndefined()
        expect(appPageRoute(searchOnly, undefined, 'search')).toEqual({
            route: 'overview',
            slot: 'search',
        })
    })
})
