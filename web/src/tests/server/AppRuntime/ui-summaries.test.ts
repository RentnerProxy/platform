import { describe, expect, mock, test } from 'bun:test'
import {
    APP_DOCKER_CONNECTION_ID,
    APP_DOCKER_INVENTORY_CAPABILITY,
} from '@/config/docker-discovery.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { PermissionKey } from '@/config/Types/permissions-config.types.ts'
import type { AppUiPage } from '@/lib/AppUi/contract.ts'
import type { AppRuntimeGrant } from '@/server/AppRuntime/Types/authority.types.ts'
import type { NativeAppUi } from '@/server/AppRuntime/ui/transport.server.ts'

const realAuthority = await import('@/server/AppRuntime/authority.server.ts')
const realServices = await import('@/server/AppRuntime/services.server.ts')
const realTransport = await import('@/server/AppRuntime/ui/transport.server.ts')
const { qualifyAppRuntimePermission } = realAuthority

function nativeApp(appId: string, installationId: string, permissionKeys: string[]): NativeAppUi {
    return {
        appId,
        installationId,
        generation: 3,
        uid: 20_001,
        archiveSha256: 'f'.repeat(64),
        name: installationId,
        entrypoint: 'ui/index.html',
        slots: ['navigation'],
        permissionKeys,
        routes: ['overview'],
        dialogs: [],
        events: [],
    }
}

const pageEntry = (id: string, permission: string) => ({
    target: 'app.page',
    id,
    title: id,
    permission,
    entry: 'overview',
    navigation: { group: 'operations', icon: 'activity' },
})
const apps = [
    // Keys come from the core as the manifest lists them, unsorted and possibly repeated.
    nativeApp('test.keys', 'keys', ['write', 'ab', 'read', 'a0', 'admin', 'a-b', 'write']),
    nativeApp('test.legacy', 'legacy', []),
    {
        ...nativeApp('test.pages', 'pages', ['read', 'admin']),
        extensions: {
            version: '1.0.0',
            extensions: [pageEntry('settings', 'admin'), pageEntry('status', 'read')],
        },
    },
]
/** What the authority reads from each generation row: held keys and the bridge version. */
const principals: Record<
    string,
    {
        held: string[]
        uiBridgeVersion: string
        permissions?: PermissionKey[]
        grants?: AppRuntimeGrant[]
    }
> = {
    keys: { held: ['write', 'ab', 'read', 'a0', 'a-b'], uiBridgeVersion: '1.2.0' },
    // A generation stored without a bridge version speaks 1.0.0.
    legacy: { held: [], uiBridgeVersion: '1.0.0' },
    pages: { held: ['read'], uiBridgeVersion: '1.2.0' },
}

void mock.module('@/server/AppRuntime/authority.server.ts', () => ({
    ...realAuthority,
    readAppUiActorInTransaction: () => Promise.resolve({}),
    readAppUiPrincipalInTransaction: (
        _transaction: unknown,
        app: NativeAppUi,
        _actor: unknown,
        includeGrants: boolean,
    ) => {
        const {
            held,
            uiBridgeVersion,
            permissions = [],
            grants = [],
        } = principals[app.installationId]!
        return Promise.resolve({
            kind: 'user',
            identity: app,
            expiresAt: new Date(Date.now() + 60_000),
            appPermissions: held
                .map((key) => qualifyAppRuntimePermission(app.appId, key))
                .toSorted(),
            permissions,
            grants: includeGrants ? grants : [],
            uiBridgeVersion,
        })
    },
}))
void mock.module('@/server/AppRuntime/services.server.ts', () => ({
    ...realServices,
    appRuntimeTransaction: (_signal: unknown, run: (transaction: unknown) => unknown) =>
        Promise.resolve(run({})),
}))
const nativeAppUis = mock(async () => apps)
const nativeAppUi = mock(async (): Promise<NativeAppUi> => {
    throw realTransport.uiProblems.missing
})
void mock.module('@/server/AppRuntime/ui/transport.server.ts', () => ({
    ...realTransport,
    appUiEnabled: () => true,
    nativeAppUi,
    nativeAppUis,
}))

const { isAppPlatformViewAuthorized, listAuthorizedAppUis } =
    await import('@/server/AppRuntime/ui/access.server.ts')

describe('listAuthorizedAppUis', () => {
    test('distinguishes a failed inventory request from an empty authorized inventory', async () => {
        nativeAppUis.mockRejectedValueOnce(new Error('inventory transport failed'))
        await expect(listAuthorizedAppUis('session', AbortSignal.timeout(1_000))).rejects.toBe(
            realTransport.uiProblems.unavailable,
        )
        nativeAppUis.mockResolvedValueOnce([])
        await expect(listAuthorizedAppUis('session', AbortSignal.timeout(1_000))).resolves.toEqual(
            [],
        )
    })

    test('reports the bridge version of each generation and the unqualified keys the user holds', async () => {
        const summaries = await listAuthorizedAppUis('session', AbortSignal.timeout(1_000))
        expect(
            summaries.map(({ installationId, generation, uiBridgeVersion, permissionKeys }) => ({
                installationId,
                generation,
                uiBridgeVersion,
                permissionKeys,
            })),
        ).toEqual([
            {
                installationId: 'keys',
                generation: 3,
                uiBridgeVersion: '1.2.0',
                // Unique and in ASCII order, without the unheld key or the app ID qualifier.
                permissionKeys: ['a-b', 'a0', 'ab', 'read', 'write'],
            },
            {
                installationId: 'legacy',
                generation: 3,
                uiBridgeVersion: '1.0.0',
                permissionKeys: [],
            },
            {
                installationId: 'pages',
                generation: 3,
                uiBridgeVersion: '1.2.0',
                permissionKeys: ['read'],
            },
        ])
    })

    test('offers declared pages by the keys the user holds and keeps one entry for slot apps', async () => {
        const summaries = await listAuthorizedAppUis('session', AbortSignal.timeout(1_000))
        expect(
            summaries.map(({ installationId, extensionCatalog, pages }) => ({
                installationId,
                extensionCatalog,
                pages,
            })),
        ).toEqual([
            {
                installationId: 'keys',
                extensionCatalog: undefined,
                pages: [
                    {
                        id: 'navigation',
                        route: 'overview',
                        title: 'keys',
                        group: 'apps',
                        icon: 'puzzle',
                    },
                ],
            },
            {
                installationId: 'legacy',
                extensionCatalog: undefined,
                pages: [
                    {
                        id: 'navigation',
                        route: 'overview',
                        title: 'legacy',
                        group: 'apps',
                        icon: 'puzzle',
                    },
                ],
            },
            {
                installationId: 'pages',
                extensionCatalog: '1.0.0',
                // The settings page needs the admin key, which this user does not hold.
                pages: [
                    {
                        id: 'status',
                        route: 'overview',
                        title: 'status',
                        group: 'operations',
                        icon: 'activity',
                    },
                ],
            },
        ])
        expect(summaries[0]).not.toHaveProperty('extensionCatalog')
    })

    test('binds a declared Platform view to the current scoped grant and Platform permissions', async () => {
        const grant: AppRuntimeGrant = {
            capability: APP_DOCKER_INVENTORY_CAPABILITY,
            resourceId: APP_DOCKER_CONNECTION_ID,
            permissionKey: 'read',
            allowService: false,
        }
        const source = {
            ...nativeApp('test.hosted-page', 'hosted', ['read', 'other']),
            nativePresentation: {
                formatVersion: 1,
                pages: [{ kind: 'platform', route: 'overview', view: 'docker-discovery' }],
            },
            extensions: { version: '1.0.0', extensions: [pageEntry('inventory', 'read')] },
        }
        const permissions = [PERMISSIONS.DOCKER_DISCOVERY_VIEW, PERMISSIONS.PROXY_HOSTS_VIEW]
        const permitted = { held: ['read'], uiBridgeVersion: '1.3.0', permissions, grants: [grant] }

        async function summarizeHostedPage(app = source, principal = permitted) {
            principals.hosted = principal
            nativeAppUis.mockResolvedValueOnce([app])
            const [summary] = await listAuthorizedAppUis('session', AbortSignal.timeout(1_000))
            return summary?.pages
        }

        expect(await summarizeHostedPage()).toEqual([
            expect.objectContaining({ route: 'overview', platformView: 'docker-discovery' }),
        ])
        expect(await summarizeHostedPage(source, { ...permitted, held: ['other'] })).toEqual([])

        const fallback: AppUiPage[] = [
            {
                id: 'inventory',
                route: 'overview',
                title: 'inventory',
                group: 'operations',
                icon: 'activity',
            },
        ]
        expect(await summarizeHostedPage(source, { ...permitted, grants: [] })).toEqual(fallback)
        expect(
            await summarizeHostedPage(source, {
                ...permitted,
                grants: [{ ...grant, resourceId: 'other-connection' }],
            }),
        ).toEqual(fallback)
        expect(
            await summarizeHostedPage(source, {
                ...permitted,
                permissions: [PERMISSIONS.DOCKER_DISCOVERY_VIEW],
            }),
        ).toEqual(fallback)
        expect(
            await summarizeHostedPage({
                ...source,
                nativePresentation: {
                    ...source.nativePresentation,
                    pages: [{ kind: 'platform', route: 'overview', view: 'unknown-view' }],
                },
            }),
        ).toEqual(fallback)

        const binding = {
            installationId: source.installationId,
            generation: source.generation,
            route: 'overview',
        }
        const check = () =>
            isAppPlatformViewAuthorized(
                'session',
                binding,
                'docker-discovery',
                AbortSignal.timeout(1_000),
            )
        principals.hosted = permitted
        nativeAppUi.mockResolvedValueOnce(source)
        await expect(check()).resolves.toBe(true)
        principals.hosted = { ...permitted, grants: [] }
        nativeAppUi.mockResolvedValueOnce(source)
        await expect(check()).resolves.toBe(false)
    })
})
