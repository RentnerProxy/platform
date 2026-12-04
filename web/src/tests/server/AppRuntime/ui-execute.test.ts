import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type {
    AppUiOperationCall,
    AppUiOperationPolicy,
} from '@/server/AppRuntime/ui/transport.server.ts'

const capability = { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' } as const
const identity = {
    appId: 'rentnerproxy.monitoring',
    installationId: 'monitoring',
    generation: 1,
    uid: 20_001,
}
const events: string[] = []
const forwardedKeys: (string | null)[] = []
let policy: AppUiOperationPolicy
let appResult: unknown
let grants: string[]
let platformPermissions: string[]
let afterCall: () => void
/** The operation permission is revoked as seen by the final, grant-bearing read. */
let revokedAtFinalRead: boolean

const realAuthority = await import('@/server/AppRuntime/authority.server.ts')
const realServices = await import('@/server/AppRuntime/services.server.ts')
const realTransport = await import('@/server/AppRuntime/ui/transport.server.ts')
const env = await import('@/server/env.server.ts')

void mock.module('@/server/AppRuntime/authority.server.ts', () => ({
    ...realAuthority,
    readAppUiActorInTransaction: (_transaction: unknown, sessionId: string) =>
        Promise.resolve({
            session: { userId: sessionId === 'other-user-session' ? 'user-b' : 'user-a' },
        }),
    readAppUiPrincipalInTransaction: (
        _transaction: unknown,
        _identity: unknown,
        _actor: unknown,
        includeGrants: boolean,
    ) => {
        events.push(`principal:${includeGrants ? 'grants' : 'plain'}`)
        return Promise.resolve({
            kind: 'user',
            identity,
            expiresAt: new Date(Date.now() + 60_000),
            appPermissions:
                includeGrants && revokedAtFinalRead
                    ? []
                    : ['app:rentnerproxy.monitoring:monitoring-read'],
            permissions: platformPermissions,
            grants: includeGrants
                ? grants.map((resourceId) => ({ resourceId, capability, allowService: false }))
                : [],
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
    nativeAppUi: () => Promise.resolve({ ...identity }),
    nativeAppUiPolicy: () => Promise.resolve(policy),
}))

const { executeAppUiCall, runAppUiOperation } =
    await import('@/server/AppRuntime/ui/access.server.ts')

const input = {
    installationId: 'monitoring',
    generation: 1,
    frameToken: 'a'.repeat(16) + '.' + 'b'.repeat(128),
    requestId: 'ui-request',
    operationId: 'get-overview',
    idempotencyKey: 'ui-call',
    payload: {},
}
const run = (call = input) =>
    executeAppUiCall('session', call, identity, AbortSignal.timeout(1_000)) as Promise<unknown>
const runDirect = (call: AppUiOperationCall, sessionId = 'second-session') =>
    runAppUiOperation(
        sessionId,
        { ...identity, installationId: call.installationId, generation: call.generation },
        policy,
        call,
        AbortSignal.timeout(1_000),
    )
const results = { capability, listField: 'hosts', resourceIdField: 'hostId' }
const page = { hosts: [{ hostId: 'host-a' }, { hostId: 'host-b' }] }

beforeEach(() => {
    events.length = 0
    forwardedKeys.length = 0
    policy = { permissionKey: 'monitoring-read', results }
    appResult = page
    grants = ['host-a']
    platformPermissions = [PERMISSIONS.APP_ACCESS, PERMISSIONS.PROXY_HOSTS_VIEW]
    afterCall = () => undefined
    revokedAtFinalRead = false
    spyOn(env, 'getAppEncryptionKey').mockReturnValue(Buffer.alloc(32, 24))
    const fetchCall = (_input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
        events.push('call')
        forwardedKeys.push(new Headers(init?.headers).get('idempotency-key'))
        afterCall()
        return Promise.resolve(Response.json(appResult))
    }
    spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(fetchCall, { preconnect: fetch.preconnect }),
    )
})

afterEach(() => {
    mock.restore()
})

test('scopes the forwarded key and keeps it stable across call paths and sessions for one user', async () => {
    await run()
    await run({ ...input, requestId: 'ui-retry' })
    const { installationId, generation, operationId, idempotencyKey, payload } = input
    await runDirect({ installationId, generation, operationId, idempotencyKey, payload })
    await runDirect(input, 'other-user-session')
    await runDirect({ ...input, installationId: 'other-installation' })
    await runDirect({ ...input, generation: 2 })
    await runDirect({ ...input, operationId: 'get-details' })
    await runDirect({ ...input, idempotencyKey: 'second-call' })

    const [frameKey, retryKey, directKey, ...differentKeys] = forwardedKeys
    for (const key of forwardedKeys) expect(key).toMatch(/^[a-f0-9]{64}$/u)
    expect(frameKey).toBe(retryKey)
    expect(frameKey).toBe(directKey)
    expect(new Set([frameKey, ...differentKeys]).size).toBe(6)
})

describe('executeAppUiCall result filtering', () => {
    test('filters with a grant-bearing principal read after the app answered', async () => {
        await expect(run()).resolves.toEqual({ hosts: [{ hostId: 'host-a' }] })
        expect(events.at(-1)).toBe('principal:grants')
        expect(events.indexOf('call')).toBeLessThan(events.lastIndexOf('principal:grants'))
    })

    test('returns an empty list without the platform permission', async () => {
        platformPermissions = [PERMISSIONS.APP_ACCESS]
        await expect(run()).resolves.toEqual({ hosts: [] })
    })

    test('honors a grant revoked while the app was answering', async () => {
        grants = ['host-a', 'host-b']
        afterCall = () => {
            grants = ['host-b']
        }
        await expect(run()).resolves.toEqual({ hosts: [{ hostId: 'host-b' }] })
    })

    test('withholds the answer when the final read no longer has the operation permission', async () => {
        revokedAtFinalRead = true
        await expect(run()).rejects.toMatchObject({ status: 403 })
        expect(events.at(-1)).toBe('principal:grants')
    })

    test('fails closed on a result that is not a filterable list', async () => {
        appResult = { ...page, total: 2 }
        await expect(run()).rejects.toMatchObject({ code: 'invalidRequest' })
    })

    test('returns the app result untouched when the policy has no results', async () => {
        policy = { permissionKey: 'monitoring-read' }
        appResult = { ...page, total: 99, nested: { anything: [1, 2] } }
        const answer = await run()
        expect(answer).toEqual(appResult)
        expect(events).not.toContain('principal:grants')
    })
})
