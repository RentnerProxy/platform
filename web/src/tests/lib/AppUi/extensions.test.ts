import { describe, expect, test } from 'bun:test'

import { APP_EXTENSION_CATALOG } from '@/config/app-extensions.config.ts'
import {
    appUiExtensions,
    parseHostCells,
    resolveAppExtensions,
    type AppExtensionSource,
} from '@/lib/AppUi/extensions.ts'
import { appPageRoute, isAppUiRouteAllowed } from '@/lib/AppUi/page-access.ts'

const page = {
    target: 'app.page',
    id: 'checks',
    title: { en: 'Health checks', de: 'Prüfungen' },
    permission: 'read',
    entry: 'checks',
    navigation: { group: 'operations', icon: 'activity' },
}
const column = {
    target: 'proxyHosts.table.column',
    id: 'availability',
    title: 'Upstream availability',
    permission: 'read',
    entry: 'get-host-availability',
    action: 'monitoring',
}
const action = {
    target: 'proxyHosts.table.rowAction',
    id: 'monitoring',
    title: 'Monitoring',
    permission: 'read',
    entry: 'details',
}

function source(extensions?: unknown, slots: AppExtensionSource['slots'] = []): AppExtensionSource {
    return {
        name: 'Watcher',
        slots,
        routes: ['overview', 'checks', 'details'],
        permissionKeys: ['read', 'write'],
        ...(extensions !== undefined && { extensions }),
    }
}

describe('resolveAppExtensions', () => {
    test('reads every target and negotiates the lower catalog version', () => {
        expect(
            resolveAppExtensions(source({ version: '1.0.0', extensions: [page, column, action] })),
        ).toEqual({
            catalog: '1.0.0',
            pages: [
                {
                    id: 'checks',
                    route: 'checks',
                    title: { en: 'Health checks', de: 'Prüfungen' },
                    group: 'operations',
                    icon: 'activity',
                    permission: 'read',
                },
            ],
            hostColumns: [
                {
                    id: 'availability',
                    title: 'Upstream availability',
                    operation: 'get-host-availability',
                    action: 'monitoring',
                    permission: 'read',
                },
            ],
            hostActions: [
                { id: 'monitoring', title: 'Monitoring', route: 'details', permission: 'read' },
            ],
        })
        // A later 1.x catalog may add optional members; this platform renders what it knows.
        const later = resolveAppExtensions(
            source({ version: '1.4.2', extensions: [{ ...page, badge: 'new' }] }),
        )
        expect(later?.catalog).toBe(APP_EXTENSION_CATALOG.version)
        expect(later?.pages.map(({ id }) => id)).toEqual(['checks'])
    })

    test('keeps slot behavior without a readable 1.x document', () => {
        for (const document of [
            undefined,
            null,
            [],
            { extensions: [page] },
            { version: '2.0.0', extensions: [page] },
            { version: '1.0', extensions: [page] },
            { version: '1.0.0', extensions: 'app.page' },
            {
                version: '1.0.0',
                extensions: Array.from(
                    { length: APP_EXTENSION_CATALOG.maxEntries + 1 },
                    () => page,
                ),
            },
        ])
            expect(resolveAppExtensions(source(document))).toBeUndefined()
    })

    test('skips unknown targets and invalid entries one by one', () => {
        const resolved = resolveAppExtensions(
            source({
                version: '1.0.0',
                extensions: [
                    { target: 'future.target', id: 'future' },
                    'app.page',
                    { ...page, id: 'Upper' },
                    { ...page, id: 'missing-route', entry: 'unknown' },
                    { ...page, id: 'missing-key', permission: 'admin' },
                    { ...page, id: 'free-icon', navigation: { group: 'apps', icon: 'smile' } },
                    { ...page, id: 'new-group', navigation: { group: 'billing', icon: 'zap' } },
                    { ...page, id: 'long-title', title: 'x'.repeat(61) },
                    { ...page, id: 'blank-title', title: { en: ' ' } },
                    { ...action, id: 'action-route', entry: 'unknown' },
                    { ...column, id: 'column-key', permission: 'admin' },
                    page,
                    { ...page, title: 'Duplicate' },
                    { ...column, id: 'checks' },
                    { ...page, id: 'open', permission: undefined, entry: 'overview' },
                ],
            }),
        )
        expect(resolved?.pages.map(({ id }) => id)).toEqual(['checks', 'open'])
        expect(resolved?.pages[1]).not.toHaveProperty('permission')
        expect(resolved?.hostColumns).toEqual([])
        expect(resolved?.hostActions).toEqual([])
    })

    test('limits each target and drops a cell action the app does not declare', () => {
        const resolved = resolveAppExtensions(
            source({
                version: '1.0.0',
                extensions: [
                    ...Array.from({ length: 10 }, (_, index) => ({ ...page, id: `page-${index}` })),
                    ...Array.from({ length: 4 }, (_, index) => ({
                        ...column,
                        id: `column-${index}`,
                        action: 'undeclared',
                    })),
                    ...Array.from({ length: 6 }, (_, index) => ({
                        ...action,
                        id: `action-${index}`,
                    })),
                ],
            }),
        )
        expect(resolved?.pages).toHaveLength(APP_EXTENSION_CATALOG.maxPages)
        expect(resolved?.hostColumns).toHaveLength(APP_EXTENSION_CATALOG.maxHostColumns)
        expect(resolved?.hostColumns.every((entry) => entry.action === undefined)).toBeTrue()
        expect(resolved?.hostActions).toHaveLength(APP_EXTENSION_CATALOG.maxHostActions)
    })
})

describe('appUiExtensions', () => {
    const document = {
        version: '1.0.0',
        extensions: [
            page,
            { ...page, id: 'overview', title: 'Watcher', permission: undefined, entry: 'overview' },
            column,
            action,
            { ...column, id: 'open-column', permission: undefined },
        ],
    }

    test('offers only the entries whose permission the user holds, without the key', () => {
        expect(appUiExtensions(source(document), ['read'])).toEqual({
            extensionCatalog: '1.0.0',
            pages: [
                {
                    id: 'checks',
                    route: 'checks',
                    title: { en: 'Health checks', de: 'Prüfungen' },
                    group: 'operations',
                    icon: 'activity',
                },
                {
                    id: 'overview',
                    route: 'overview',
                    title: 'Watcher',
                    group: 'operations',
                    icon: 'activity',
                },
            ],
            deniedRoutes: [],
            hostColumns: [
                { id: 'availability', title: 'Upstream availability', action: 'monitoring' },
                { id: 'open-column', title: 'Upstream availability', action: 'monitoring' },
            ],
            hostActions: [{ id: 'monitoring', title: 'Monitoring', route: 'details' }],
        })
        // Without the key the action is gone, so the open column's cells open nothing.
        expect(appUiExtensions(source(document), [])).toEqual({
            extensionCatalog: '1.0.0',
            pages: [
                {
                    id: 'overview',
                    route: 'overview',
                    title: 'Watcher',
                    group: 'operations',
                    icon: 'activity',
                },
            ],
            deniedRoutes: ['checks', 'details'],
            hostColumns: [{ id: 'open-column', title: 'Upstream availability' }],
            hostActions: [],
        })
    })

    test('ignores slots once the app declares extensions, even without entries', () => {
        expect(
            appUiExtensions(
                source({ version: '1.0.0', extensions: [] }, ['navigation', 'search']),
                ['read'],
            ),
        ).toEqual({
            extensionCatalog: '1.0.0',
            pages: [],
            deniedRoutes: [],
            hostColumns: [],
            hostActions: [],
        })
    })

    test('opens a shared route only on surfaces with a granted entry', () => {
        const app = source({
            version: '1.0.0',
            extensions: [
                page,
                { ...page, id: 'public', entry: 'overview', permission: undefined },
                { ...action, entry: page.entry, permission: 'write' },
            ],
        })
        expect(appUiExtensions(app, ['read', 'write']).deniedRoutes).toEqual([])
        const summary = { slots: [...app.slots], routes: [...app.routes] }

        const pageOnly = { ...summary, ...appUiExtensions(app, ['read']) }
        expect(pageOnly.pages.map(({ route }) => route)).toEqual(['checks', 'overview'])
        expect(pageOnly.hostActions).toEqual([])
        expect(appPageRoute(pageOnly, 'checks', undefined)?.route).toBe('checks')
        expect(isAppUiRouteAllowed(pageOnly, 'checks', 'another-action')).toBeFalse()

        const actionOnly = { ...summary, ...appUiExtensions(app, ['write']) }
        expect(actionOnly.pages.map(({ route }) => route)).toEqual(['overview'])
        expect(actionOnly.hostActions.map(({ route }) => route)).toEqual(['checks'])
        expect(appPageRoute(actionOnly, 'checks', undefined)).toBeUndefined()
        expect(isAppUiRouteAllowed(actionOnly, 'checks', action.id)).toBeTrue()
    })

    test('keeps a partially granted route closed on a surface with no entry for it', () => {
        const app = source({
            version: '1.0.0',
            extensions: [
                page,
                { ...page, id: 'configure-checks', permission: 'write' },
                action,
                { ...action, id: 'configure-monitoring', permission: 'write' },
            ],
        })
        const summary = {
            slots: [...app.slots],
            routes: [...app.routes],
            ...appUiExtensions(app, ['read']),
        }

        expect(summary).toMatchObject({
            deniedRoutes: ['details'],
            deniedHostActionRoutes: ['checks'],
        })
        expect(appPageRoute(summary, 'checks', undefined)?.route).toBe('checks')
        expect(appPageRoute(summary, 'details', undefined)).toBeUndefined()
        expect(isAppUiRouteAllowed(summary, 'details', action.id)).toBeTrue()
        expect(isAppUiRouteAllowed(summary, 'checks', action.id)).toBeFalse()
    })

    test('keeps one apps entry for a slot-only navigation app and no host extensions', () => {
        expect(appUiExtensions(source(undefined, ['navigation', 'proxyHostTab']), [])).toEqual({
            pages: [
                {
                    id: 'navigation',
                    route: 'overview',
                    title: 'Watcher',
                    group: 'apps',
                    icon: 'puzzle',
                },
            ],
            deniedRoutes: [],
            hostColumns: [],
            hostActions: [],
        })
        expect(appUiExtensions(source(undefined, ['proxyHostTab']), [])).toEqual({
            pages: [],
            deniedRoutes: [],
            hostColumns: [],
            hostActions: [],
        })
    })
})

describe('parseHostCells', () => {
    const first = '0198d98a-0000-7000-8000-000000000001'
    const second = '0198d98a-0000-7000-8000-000000000002'
    const third = '0198d98a-0000-7000-8000-000000000003'

    test('keeps valid cells of the requested hosts and drops everything else', () => {
        expect(
            parseHostCells(
                [
                    {
                        proxyHostId: first,
                        status: { tone: 'positive', label: { en: 'Healthy', de: 'Gesund' } },
                        time: '2026-11-29T16:53:31.825Z',
                        measure: { value: 16, unit: 'ms' },
                        extra: 'ignored',
                    },
                    { proxyHostId: second, text: 'Paused' },
                    // Not requested, malformed, empty, or answered twice: no data for that host.
                    { proxyHostId: '0198d98a-0000-7000-8000-000000000009', text: 'Other' },
                    { proxyHostId: first.toUpperCase(), text: 'Upper' },
                    { proxyHostId: third, status: { tone: 'rainbow', label: 'Odd' } },
                    { proxyHostId: third, measure: { value: Number.NaN, unit: 'ms' } },
                    { proxyHostId: third, time: 'yesterday' },
                    { proxyHostId: third, text: 'x'.repeat(121) },
                    { proxyHostId: third },
                    { proxyHostId: second, text: 'Duplicate' },
                    'cell',
                ],
                new Set([first, second, third]),
            ),
        ).toEqual({
            [first]: {
                status: { tone: 'positive', label: { en: 'Healthy', de: 'Gesund' } },
                time: '2026-11-29T16:53:31.825Z',
                measure: { value: 16, unit: 'ms' },
            },
        })
    })
})
