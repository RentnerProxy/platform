import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { AppUiOperationCall, NativeAppUi } from '@/server/AppRuntime/ui/transport.server.ts'

const capability = { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' } as const
const hostA = '0198d98a-0000-7000-8000-000000000001'
const hostB = '0198d98a-0000-7000-8000-000000000002'
const hostC = '0198d98a-0000-7000-8000-000000000003'

const column = (id: string, entry: string, permission?: string) => ({
    target: 'proxyHosts.table.column',
    id,
    title: id,
    entry,
    ...(permission && { permission }),
})
const rowAction = {
    target: 'proxyHosts.table.rowAction',
    id: 'details',
    title: 'Details',
    entry: 'overview',
}

function app(installationId: string, extensions?: unknown[]): NativeAppUi {
    return {
        appId: `test.${installationId}`,
        installationId,
        generation: 4,
        uid: 20_001,
        archiveSha256: 'f'.repeat(64),
        name: installationId,
        entrypoint: 'ui/index.html',
        slots: [],
        permissionKeys: ['read', 'admin'],
        routes: ['overview'],
        dialogs: [],
        events: [],
        ...(extensions && { extensions: { version: '1.0.0', extensions } }),
    }
}

let apps: NativeAppUi[]
/** The grants and held app keys each installation has for this user. */
let access: Record<string, { grants: string[]; held: string[] }>
let answers: Record<string, (signal: AbortSignal) => unknown>
const sessionId = '0198d98a-0000-7000-8000-000000000004'
type NativeCall = typeof import('@/server/AppRuntime/ui/transport.server.ts').nativeAppUiCall
const calls: {
    input: AppUiOperationCall
    sessionId: string
    binding: Parameters<NativeCall>[2]
}[] = []

const realAuthority = await import('@/server/AppRuntime/authority.server.ts')
const { AppRuntimeAuthorityError } = await import('@/server/AppRuntime/Types/authority.types.ts')
const realServices = await import('@/server/AppRuntime/services.server.ts')
const realTransport = await import('@/server/AppRuntime/ui/transport.server.ts')

void mock.module('@/server/AppRuntime/authority.server.ts', () => ({
    ...realAuthority,
    readAppUiActorInTransaction: () =>
        Promise.resolve({
            session: { userId: 'user-a' },
            actor: { permissions: canViewHosts ? [PERMISSIONS.PROXY_HOSTS_VIEW] : [] },
        }),
    readAppUiPrincipalInTransaction: (_transaction: unknown, identity: NativeAppUi) => {
        const entry = access[identity.installationId]
        if (!entry) throw new AppRuntimeAuthorityError('forbidden')
        return Promise.resolve({
            kind: 'user',
            identity,
            expiresAt: new Date(Date.now() + 60_000),
            appPermissions: entry.held.map((key) => `app:${identity.appId}:${key}`),
            permissions: [PERMISSIONS.APP_ACCESS, PERMISSIONS.PROXY_HOSTS_VIEW],
            grants: entry.grants.map((resourceId) =>
                resourceId === 'all'
                    ? {
                          resourceId,
                          capability: { id: capability.id, scope: 'allProxyHosts' },
                          allowService: false,
                      }
                    : { resourceId, capability, allowService: false },
            ),
        })
    },
}))
/** The hosts the platform knows; a requested ID outside them is never sent to an app. */
let knownHostIds: string[]
let ownerRows: { proxyHostId: string; installationId: string }[]
let canViewHosts: boolean
const realProxyHosts =
    await import('@/server/Admin/ProxyHostManagement/proxy-hosts.storage.server.ts')
void mock.module('@/server/Admin/ProxyHostManagement/proxy-hosts.storage.server.ts', () => ({
    ...realProxyHosts,
    readProxyHostOwnersInTransaction: (_transaction: unknown, ids: readonly string[]) =>
        Promise.resolve(ownerRows.filter(({ proxyHostId }) => ids.includes(proxyHostId))),
    readExistingProxyHostIdsInTransaction: (_transaction: unknown, ids: readonly string[]) =>
        Promise.resolve(knownHostIds.filter((id) => ids.includes(id))),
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
    nativeAppUiCall: (
        input: AppUiOperationCall,
        callerSessionId: string,
        binding: Parameters<NativeCall>[2],
        signal: AbortSignal,
    ) => {
        calls.push({ input, sessionId: callerSessionId, binding })
        const answer = answers[input.operationId]
        if (!answer) return Promise.reject(realTransport.uiProblems.missing)
        return Promise.resolve(answer(signal))
    },
}))

const { readAppHostTables } = await import('@/server/AppRuntime/ui/host-table.server.ts')
const read = (ids = [hostA, hostB, hostC], appTimeoutMs?: number) =>
    readAppHostTables(sessionId, ids, AbortSignal.timeout(1_000), {
        ...(appTimeoutMs !== undefined && { appTimeoutMs }),
    })

beforeEach(() => {
    ownerRows = []
    canViewHosts = true
    calls.length = 0
    knownHostIds = [hostA, hostB, hostC]
    answers = {
        'get-cells': () => ({
            cells: [
                { proxyHostId: hostA, status: { tone: 'positive', label: 'Healthy' } },
                // A covered host that is not requested must never become a table cell.
                { proxyHostId: hostC, text: 'Outside requested scope' },
            ],
        }),
    }
    access = { watcher: { grants: [hostA, hostB], held: ['read'] } }
    apps = [app('watcher', [column('state', 'get-cells', 'read'), rowAction])]
})

describe('readAppHostTables', () => {
    test('only identifies current authorized owners of requested hosts without sending them to any app', async () => {
        apps = [app('owner'), app('private'), app('unrelated')]
        access = { owner: { grants: [], held: [] }, unrelated: { grants: [], held: [] } }
        ownerRows = [
            { proxyHostId: hostA, installationId: 'owner' },
            { proxyHostId: hostB, installationId: 'private' },
            { proxyHostId: hostC, installationId: 'owner' },
        ]
        const lookup = () =>
            readAppHostTables(sessionId, [hostA, hostB], AbortSignal.timeout(1000), {
                includeOwners: true,
            })
        expect(await lookup()).toEqual([
            {
                installationId: 'owner',
                generation: 4,
                columns: [],
                coveredHostIds: [],
                ownedHostIds: [hostA],
            },
        ])
        canViewHosts = false
        expect(await lookup()).toEqual([])
        expect(await read()).toEqual([])
        expect(calls).toEqual([])
    })

    test('never asks an app about a host the platform does not know', async () => {
        knownHostIds = [hostB]
        access = { watcher: { grants: ['all'], held: ['read'] } }
        const [table] = await read([hostA, hostB])
        expect(table?.coveredHostIds).toEqual([hostB])
        expect(calls.map(({ input }) => input.payload)).toEqual([{ proxyHostIds: [hostB] }])
    })

    test('keeps the requested order when the database returns IDs in a different order', async () => {
        const [table] = await read([hostB, hostA])
        expect(table?.coveredHostIds).toEqual([hostB, hostA])
        expect(calls[0]?.input.payload).toEqual({ proxyHostIds: [hostB, hostA] })
    })

    test('asks each app about the hosts its grants cover and keeps only their cells', async () => {
        expect(await read()).toEqual([
            {
                installationId: 'watcher',
                generation: 4,
                coveredHostIds: [hostA, hostB],
                columns: [
                    {
                        id: 'state',
                        status: 'available',
                        cells: { [hostA]: { status: { tone: 'positive', label: 'Healthy' } } },
                    },
                ],
            },
        ])
        expect(calls).toEqual([
            {
                input: {
                    installationId: 'watcher',
                    generation: 4,
                    operationId: 'get-cells',
                    idempotencyKey: expect.stringMatching(
                        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
                    ),
                    payload: { proxyHostIds: [hostA, hostB] },
                },
                sessionId,
                binding: { kind: 'hostTable' },
            },
        ])
    })

    test('leaves out apps without host extensions or without access for this user', async () => {
        apps = [
            app('slots'),
            app('pages', [
                {
                    target: 'app.page',
                    id: 'p',
                    title: 'P',
                    entry: 'overview',
                    navigation: { group: 'apps', icon: 'zap' },
                },
            ]),
            app('hidden', [rowAction]),
            ...apps,
        ]
        expect((await read()).map(({ installationId }) => installationId)).toEqual(['watcher'])
    })

    test('reports row action coverage for an all-hosts grant without calling the app', async () => {
        apps = [app('actions', [rowAction])]
        access = { actions: { grants: ['all'], held: [] } }
        expect(await read()).toEqual([
            {
                installationId: 'actions',
                generation: 4,
                coveredHostIds: [hostA, hostB, hostC],
                columns: [],
            },
        ])
        expect(calls).toEqual([])
    })

    test('skips a column whose permission the user lacks and answers no hosts without a call', async () => {
        apps = [
            app('watcher', [column('admin', 'get-cells', 'admin'), column('state', 'get-cells')]),
        ]
        access = { watcher: { grants: [], held: ['read'] } }
        expect(await read()).toEqual([
            {
                installationId: 'watcher',
                generation: 4,
                coveredHostIds: [],
                columns: [{ id: 'state', status: 'available', cells: {} }],
            },
        ])
        expect(calls).toEqual([])
    })

    test('marks rejected and failed columns unavailable without withholding sibling columns', async () => {
        answers.plain = () => {
            throw realTransport.uiProblems.forbidden
        }
        answers.failing = () => {
            throw realTransport.uiProblems.upstream
        }
        apps = [
            app('one', [column('plain', 'plain'), column('missing', 'unknown-operation')]),
            app('two', [column('failing', 'failing'), column('state', 'get-cells')]),
        ]
        access = Object.fromEntries(
            ['one', 'two'].map((id) => [id, { grants: [hostA], held: ['read'] }]),
        )
        const tables = await read()
        expect(
            tables.flatMap(({ columns }) => columns.map(({ id, status }) => [id, status])),
        ).toEqual([
            ['plain', 'unavailable'],
            ['missing', 'unavailable'],
            ['failing', 'unavailable'],
            ['state', 'available'],
        ])
        expect(
            calls
                .filter(({ input }) => input.installationId === 'one')
                .map(({ input }) => input.operationId),
        ).toEqual(['plain', 'unknown-operation'])
        expect(
            calls
                .filter(({ input }) => input.installationId === 'two')
                .map(({ input }) => input.operationId),
        ).toEqual(['failing', 'get-cells'])
    })

    test('a late or oversized answer leaves only the columns of that app unavailable', async () => {
        access = {
            watcher: { grants: [hostA, hostB], held: ['read'] },
            slow: { grants: [hostA, hostB], held: ['read'] },
            large: { grants: [hostA, hostB], held: ['read'] },
        }
        // The slow app answers only when its deadline gives up on it.
        answers['get-late-cells'] = (signal) =>
            signal.aborted
                ? Promise.reject(signal.reason)
                : new Promise((_resolve, reject) =>
                      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
                  )
        answers['get-large-cells'] = () => {
            throw realTransport.uiProblems.tooLarge
        }
        apps = [
            app('slow', [column('late', 'get-late-cells', 'read')]),
            app('large', [column('large', 'get-large-cells', 'read')]),
            ...apps,
        ]
        const started = performance.now()
        const tables = await read(undefined, 50)
        // Well inside the request's own second: the slow app did not hold up the others.
        expect(performance.now() - started).toBeLessThan(900)
        expect(
            tables.map(({ installationId, columns }) => [
                installationId,
                columns.map(({ status }) => status),
            ]),
        ).toEqual([
            ['slow', ['unavailable']],
            ['large', ['unavailable']],
            ['watcher', ['available']],
        ])
    })

    test('withholds the cells when the core denies the operation permission', async () => {
        access = { watcher: { grants: [hostA], held: [] } }
        apps = [app('watcher', [column('state', 'get-cells')])]
        answers['get-cells'] = () => {
            throw realTransport.uiProblems.forbidden
        }
        expect((await read())[0]?.columns).toEqual([{ id: 'state', status: 'unavailable' }])
        expect(calls).toHaveLength(1)
    })
})
