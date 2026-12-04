import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { SESSION_COOKIE_NAME } from '@/config/auth.config.ts'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'

const origin = 'https://appliance.example.test'
const callUrl = new URL(APP_UI_PREFIX + 'call', origin)
const sessionId = '0198d98a-0000-7000-8000-000000000001'
const otherSessionId = '0198d98a-0000-7000-8000-000000000002'
const sessionCookie = 'fixture-session-cookie'
const input = {
    installationId: 'monitoring',
    generation: 1,
    frameToken: 'a'.repeat(16) + '.' + 'b'.repeat(128),
    requestId: 'ui-request',
    operationId: 'get-overview',
    idempotencyKey: 'ui-call',
    payload: { cursor: 'next-page' },
}
const result = { hosts: [{ hostId: 'host-a' }], nextCursor: null }

const env = await import('@/server/env.server.ts')
const sessions = await import('@/server/Auth/Access/sessions.service.ts')
const realTransport = await import('@/server/AppRuntime/ui/transport.server.ts')
const lookupSession = mock(async (token: string) =>
    token === sessionCookie ? { id: sessionId } : null,
)

void mock.module('@/server/env.server.ts', () => ({ ...env, getPublicOrigin: () => origin }))
void mock.module('@/server/Auth/Access/sessions.service.ts', () => ({
    ...sessions,
    getSessionByTokenService: lookupSession,
}))
void mock.module('@/server/AppRuntime/ui/transport.server.ts', () => ({
    ...realTransport,
    appUiEnabled: () => true,
}))

const { serveAppUiHttp } = await import('@/server/AppRuntime/ui/http.server.ts')
const { nativeAppUiCall } = realTransport
const fetchCall = mock(
    async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
        Response.json(result),
)

beforeEach(() => {
    lookupSession.mockClear()
    fetchCall.mockClear()
    fetchCall.mockImplementation(async () => Response.json(result))
    spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(fetchCall, { preconnect: fetch.preconnect }),
    )
})

afterEach(() => mock.restore())

function browserCall({
    site = 'same-origin',
    requestOrigin = origin,
    cookie = sessionCookie,
    body = input,
}: {
    site?: string
    requestOrigin?: string
    cookie?: string | null
    body?: object
} = {}) {
    return serveAppUiHttp(
        new Request(callUrl, {
            method: 'POST',
            headers: {
                origin: requestOrigin,
                'sec-fetch-site': site,
                ...(cookie === null ? {} : { cookie: `${SESSION_COOKIE_NAME}=${cookie}` }),
                'content-type': 'application/json',
            },
            body: JSON.stringify(body),
        }),
        callUrl,
    )
}

test('dispatches the authenticated session and frame binding only over the private app UI socket', async () => {
    const response = await browserCall()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, payload: result })
    expect(lookupSession).toHaveBeenCalledWith(sessionCookie)
    expect(fetchCall).toHaveBeenCalledTimes(1)
    const [url, options] = fetchCall.mock.calls[0]!
    expect(url).toBe('http://localhost/v1/apps/monitoring/1/operations/get-overview')
    expect(options).toMatchObject({
        method: 'POST',
        unix: '/run/rentnerproxy/app-ui/web.sock',
        redirect: 'error',
    })
    expect(new Headers(options?.headers)).toEqual(
        new Headers({ 'Content-Type': 'application/json' }),
    )
    expect(JSON.parse(String(options?.body))).toEqual({
        sessionId,
        idempotencyKey: input.idempotencyKey,
        binding: { kind: 'frame', token: input.frameToken, origin },
        payload: input.payload,
    })
})

test('passes the client key unchanged for the core to scope across frame and host-table calls', async () => {
    const signal = AbortSignal.timeout(1_000)
    await nativeAppUiCall(
        input,
        sessionId,
        { kind: 'frame', token: input.frameToken, origin },
        signal,
    )
    await nativeAppUiCall(input, otherSessionId, { kind: 'hostTable' }, signal)
    expect(fetchCall.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toEqual([
        {
            sessionId,
            idempotencyKey: input.idempotencyKey,
            binding: { kind: 'frame', token: input.frameToken, origin },
            payload: input.payload,
        },
        {
            sessionId: otherSessionId,
            idempotencyKey: input.idempotencyKey,
            binding: { kind: 'hostTable' },
            payload: input.payload,
        },
    ])
    expect(fetchCall.mock.calls.every(([, options]) => options?.signal === signal)).toBe(true)
})

test.each([{ requestOrigin: 'https://elsewhere.example.test' }, { site: 'cross-site' }])(
    'rejects a foreign browser call before resolving the session or dispatching it',
    async (options) => {
        const response = await browserCall(options)
        expect(response.status).toBe(403)
        expect(lookupSession).not.toHaveBeenCalled()
        expect(fetchCall).not.toHaveBeenCalled()
    },
)

test.each([null, 'unrecognized-cookie'])(
    'rejects a call without an authenticated session (%s)',
    async (cookie) => {
        const response = await browserCall({ cookie })
        expect(response.status).toBe(401)
        expect(fetchCall).not.toHaveBeenCalled()
    },
)

test('rejects browser-supplied session and binding fields', async () => {
    const response = await browserCall({
        body: { ...input, sessionId: otherSessionId, binding: { kind: 'hostTable' } },
    })
    expect(response.status).toBe(400)
    expect(fetchCall).not.toHaveBeenCalled()
})

test('returns the core authorization error with the browser request ID', async () => {
    fetchCall.mockImplementation(async () => new Response(null, { status: 403 }))
    const response = await browserCall()
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
        ok: false,
        problem: { code: 'scopeDenied', requestId: input.requestId },
    })
})
