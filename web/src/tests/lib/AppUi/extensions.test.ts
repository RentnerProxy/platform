import { describe, expect, test } from 'bun:test'

import { APP_EXTENSION_CATALOG } from '@/config/app-extensions.config.ts'
import {
    appUiPages,
    resolveAppExtensions,
    type AppExtensionSource,
} from '@/lib/AppUi/extensions.ts'

const page = {
    target: 'app.page',
    id: 'checks',
    title: { en: 'Health checks', de: 'Prüfungen' },
    permission: 'read',
    entry: 'checks',
    navigation: { group: 'operations', icon: 'activity' },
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
    test('reads declared pages and negotiates the lower catalog version', () => {
        expect(resolveAppExtensions(source({ version: '1.0.0', extensions: [page] }))).toEqual({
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
                    page,
                    { ...page, title: 'Duplicate' },
                    { ...page, id: 'open', permission: undefined, entry: 'overview' },
                ],
            }),
        )
        expect(resolved?.pages.map(({ id }) => id)).toEqual(['checks', 'open'])
        expect(resolved?.pages[1]).not.toHaveProperty('permission')
    })

    test('limits the number of pages', () => {
        const resolved = resolveAppExtensions(
            source({
                version: '1.0.0',
                extensions: Array.from({ length: 10 }, (_, index) => ({
                    ...page,
                    id: `page-${index}`,
                })),
            }),
        )
        expect(resolved?.pages).toHaveLength(APP_EXTENSION_CATALOG.maxPages)
    })
})

describe('appUiPages', () => {
    const document = {
        version: '1.0.0',
        extensions: [
            page,
            { ...page, id: 'overview', title: 'Watcher', permission: undefined, entry: 'overview' },
        ],
    }

    test('offers only the pages whose permission the user holds, without the key', () => {
        expect(appUiPages(source(document), ['read'])).toEqual({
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
        })
        expect(appUiPages(source(document), []).pages.map(({ id }) => id)).toEqual(['overview'])
    })

    test('ignores slots once the app declares extensions, even without pages', () => {
        expect(
            appUiPages(source({ version: '1.0.0', extensions: [] }, ['navigation', 'search']), [
                'read',
            ]),
        ).toEqual({ extensionCatalog: '1.0.0', pages: [] })
    })

    test('keeps one apps entry for a slot-only navigation app', () => {
        expect(appUiPages(source(undefined, ['navigation']), [])).toEqual({
            pages: [
                {
                    id: 'navigation',
                    route: 'overview',
                    title: 'Watcher',
                    group: 'apps',
                    icon: 'puzzle',
                },
            ],
        })
        expect(appUiPages(source(undefined, ['proxyHostTab']), [])).toEqual({ pages: [] })
    })
})
