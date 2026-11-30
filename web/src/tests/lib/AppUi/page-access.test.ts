import { describe, expect, test } from 'bun:test'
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
        expect(appPageRoute(extended, undefined, undefined)).toEqual({
            route: 'checks',
            slot: 'navigation',
        })
        // Other routes of the app stay reachable from inside its pages.
        expect(appPageRoute(extended, 'details', undefined)?.route).toBe('details')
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
    })
})
