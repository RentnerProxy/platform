import { describe, expect, mock, test } from 'bun:test'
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

const apps = [
    // Keys come from the core as the manifest lists them, unsorted and possibly repeated.
    nativeApp('test.keys', 'keys', ['write', 'ab', 'read', 'a0', 'admin', 'a-b', 'write']),
    nativeApp('test.legacy', 'legacy', []),
]
/** What the authority reads from each generation row: held keys and the bridge version. */
const principals: Record<string, { held: string[]; uiBridgeVersion: string }> = {
    keys: { held: ['write', 'ab', 'read', 'a0', 'a-b'], uiBridgeVersion: '1.2.0' },
    // A generation stored without a bridge version speaks 1.0.0.
    legacy: { held: [], uiBridgeVersion: '1.0.0' },
}

void mock.module('@/server/AppRuntime/authority.server.ts', () => ({
    ...realAuthority,
    readAppUiActorInTransaction: () => Promise.resolve({}),
    readAppUiPrincipalInTransaction: (_transaction: unknown, app: NativeAppUi) => {
        const { held, uiBridgeVersion } = principals[app.installationId]!
        return Promise.resolve({
            kind: 'user',
            identity: app,
            expiresAt: new Date(Date.now() + 60_000),
            appPermissions: held
                .map((key) => qualifyAppRuntimePermission(app.appId, key))
                .toSorted(),
            permissions: [],
            grants: [],
            uiBridgeVersion,
        })
    },
}))
void mock.module('@/server/AppRuntime/services.server.ts', () => ({
    ...realServices,
    appRuntimeTransaction: (_signal: unknown, run: (transaction: unknown) => unknown) =>
        Promise.resolve(run({})),
}))
void mock.module('@/server/AppRuntime/ui/transport.server.ts', () => ({
    ...realTransport,
    appUiEnabled: () => true,
    nativeAppUis: () => Promise.resolve(apps),
}))

const { listAuthorizedAppUis } = await import('@/server/AppRuntime/ui/access.server.ts')

describe('listAuthorizedAppUis', () => {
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
        ])
    })
})
