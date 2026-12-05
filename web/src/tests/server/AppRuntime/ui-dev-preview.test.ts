import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APP_UI_DEV_PREFIX } from '@/lib/AppUi/paths.ts'
import { AppRuntimeAuthorityError } from '@/server/AppRuntime/Types/authority.types.ts'
import type { CurrentSession } from '@/server/Auth/Core/Types/auth-service.types.ts'

function fixtureSession(id: string, role: string): CurrentSession {
    return {
        id,
        expiresAt: new Date(Date.now() + 3_600_000),
        reauthenticatedAt: new Date(),
        user: {
            id,
            displayName: role,
            email: role + '@example.test',
            profileImageVersion: null,
            roles: [role],
            permissions: [],
            language: 'en',
            themeMode: 'light',
        },
    }
}
let sessions: Record<string, CurrentSession>
await mock.module('@/server/Auth/Access/sessions.service.ts', () => ({
    getSessionByTokenService: async (token: string) => sessions[token] ?? null,
}))
await mock.module('@/server/AppRuntime/authority.server.ts', () => ({
    readAppUiActorInTransaction: async (_transaction: unknown, sessionId: string) => {
        const session = Object.values(sessions).find(
            ({ id, expiresAt }) => id === sessionId && expiresAt.getTime() > Date.now(),
        )
        if (!session) throw new AppRuntimeAuthorityError('unauthorized')
        return { actor: session.user }
    },
}))
await mock.module('@/server/AppRuntime/services.server.ts', () => ({
    appRuntimeTransaction: (_signal: AbortSignal, run: (transaction: unknown) => unknown) =>
        run(null),
}))
const { getPublicOrigin } = await import('@/server/env.server.ts')
const { appUiDevApi, appUiDevDirectory, issueAppUiDevDocumentPath, serveAppUiDevPreview } =
    await import('@/server/AppRuntime/ui/dev-preview.server.ts')

const origin = getPublicOrigin()!
const prefix = origin + APP_UI_DEV_PREFIX
let framePrefix: string
const root = await mkdtemp(join(tmpdir(), 'rentnerproxy-app-ui-dev-'))
const ui = join(root, 'ui')
await mkdir(join(ui, 'assets'), { recursive: true })
await writeFile(join(ui, 'index.html'), '<!doctype html><script type="module" src="assets/app.js">')
await writeFile(join(ui, 'assets', 'app.js'), 'export {}')
await writeFile(join(root, 'outside.js'), 'export const outside = true')
// A junction needs no privileges on Windows; elsewhere it is an ordinary directory link.
await symlink(root, join(ui, 'linked'), 'junction')

const received: unknown[] = []
let redirectTargetHits = 0
const devHost = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
        if (new URL(request.url).pathname === '/target') {
            redirectTargetHits += 1
            return Response.json({ ok: true, payload: { followed: true } })
        }
        const body = (await request.json()) as { operationId: string; payload: unknown }
        received.push(body)
        if (body.operationId === 'echo') return Response.json({ ok: true, payload: body.payload })
        if (body.operationId === 'refuse')
            return Response.json({
                ok: false,
                problem: { status: 409, code: 'conflict', title: 'The entry changed.' },
            })
        // A redirect to a route that would answer well: refusing it is the only way to fail.
        if (body.operationId === 'moved')
            return Response.redirect(new URL('/target', request.url), 302)
        if (body.operationId === 'flood')
            return new Response(`{"ok":true,"payload":{"text":"${'x'.repeat(1_200_000)}"}}`, {
                headers: { 'Content-Type': 'application/json' },
            })
        return Response.json({ ok: 'maybe' })
    },
})

const session = { cookie: 'rentnerproxy_session=signed-in' }
const iframe = {
    ...session,
    'sec-fetch-dest': 'iframe',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
}
const script = { origin: 'null', 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' }
const environment = { ...process.env }

function serve(path: string, init?: RequestInit) {
    const url = new URL(prefix + path)
    return serveAppUiDevPreview(new Request(url, init), url)
}

function serveFrame(path: string, init?: RequestInit) {
    return serve(framePrefix + path, init)
}

function call(body: unknown, headers: Record<string, string> = {}) {
    return serve('call', {
        method: 'POST',
        headers: {
            ...session,
            origin,
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json',
            ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    })
}

function operation(operationId: string, payload: Record<string, unknown> = { id: 7 }) {
    return {
        requestId: 'request-1',
        operationId,
        idempotencyKey: 'key-1',
        permissionKeys: ['monitor-read'],
        payload,
    }
}

beforeEach(() => {
    process.env.APP_UI_DEV_DIR = ui
    process.env.APP_UI_DEV_API = devHost.url.href + 'dev/v1/platform-call'
    sessions = {
        'signed-in': fixtureSession('owner-session', 'owner'),
        'other-owner': fixtureSession('other-owner-session', 'owner'),
        viewer: fixtureSession('viewer-session', 'viewer'),
    }
    const owner = sessions['signed-in']!
    const frame = issueAppUiDevDocumentPath(owner)
    if (!frame) throw new Error('The owner test frame was not issued.')
    framePrefix = frame.slice(APP_UI_DEV_PREFIX.length, -'index.html'.length)
    received.length = 0
})

afterEach(() => {
    process.env = { ...environment }
})

afterAll(async () => {
    await devHost.stop(true)
    await rm(root, { recursive: true, force: true })
})

describe('app UI dev preview settings', () => {
    test('accepts only an absolute folder and a loopback dev host outside production', () => {
        expect(appUiDevDirectory()).toBe(ui)
        expect(appUiDevApi()?.hostname).toBe('127.0.0.1')
        for (const api of [
            'http://localhost:8787/call',
            'https://[::1]:8443/call',
            'http://127.0.0.1/call',
        ]) {
            process.env.APP_UI_DEV_API = api
            expect(appUiDevApi()?.href).toBe(api)
        }
        for (const api of [
            'http://192.168.1.10/call',
            'http://example.test/call',
            'ftp://127.0.0.1/call',
            'not a url',
            '',
        ]) {
            process.env.APP_UI_DEV_API = api
            expect(appUiDevApi()).toBeUndefined()
        }
        process.env.APP_UI_DEV_DIR = 'relative/ui'
        expect(appUiDevDirectory()).toBeUndefined()
        process.env.APP_UI_DEV_DIR = ui
        process.env.APP_UI_DEV_API = devHost.url.href
        process.env.NODE_ENV = 'production'
        expect(appUiDevDirectory()).toBeUndefined()
        expect(appUiDevApi()).toBeUndefined()
    })
})

describe('app UI dev preview files', () => {
    test('serves the document to a signed-in frame under the asset policy', async () => {
        const response = await serveFrame('index.html', { headers: iframe })
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
        const policy = response.headers.get('content-security-policy')!
        expect(policy).toContain('script-src ' + prefix + framePrefix)
        expect(policy).toContain('sandbox allow-scripts')
        expect(policy).not.toContain('allow-same-origin')
        expect(response.headers.get('cache-control')).toBe('private, no-store')
        expect(response.headers.get('access-control-allow-origin')).toBeNull()
        expect(await response.text()).toContain('assets/app.js')
    })

    test('lets the opaque frame load its scripts while its Owner session is active', async () => {
        const response = await serveFrame('assets/app.js', { headers: script })
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toContain('javascript')
        expect(response.headers.get('access-control-allow-origin')).toBe('null')
        expect(await response.text()).toBe('export {}')
        sessions['signed-in'] = fixtureSession('owner-session', 'viewer')
        expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
        expect(issueAppUiDevDocumentPath(sessions['signed-in'])).toBeNull()
        delete sessions['signed-in']
        expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
    })

    test('every asset path needs a current preview ticket', async () => {
        expect((await serve('assets/app.js', { headers: script })).status).toBe(404)
        expect((await serve(`${'x'.repeat(43)}/assets/app.js`, { headers: script })).status).toBe(
            404,
        )
        const now = spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001)
        try {
            expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
        } finally {
            now.mockRestore()
        }
    })

    test('extends a live ticket only for its Owner session and never revives an expired ticket', async () => {
        const documentPath = `${APP_UI_DEV_PREFIX}${framePrefix}index.html`
        const owner = sessions['signed-in']!
        const other = sessions['other-owner']!
        const start = Date.now()
        const now = spyOn(Date, 'now').mockReturnValue(start + 300_000)
        try {
            expect(issueAppUiDevDocumentPath(other, documentPath)).not.toBe(documentPath)
            expect(issueAppUiDevDocumentPath(owner, documentPath)).toBe(documentPath)
            now.mockReturnValue(start + 601_000)
            expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(200)
            // Loading an asset stays read-only and the old path cannot be renewed after expiry.
            now.mockReturnValue(start + 901_000)
            expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
            expect(issueAppUiDevDocumentPath(owner, documentPath)).not.toBe(documentPath)
            expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
        } finally {
            now.mockRestore()
        }
    })

    test('another Owner cannot extend a ticket and renewal is capped by session expiry', async () => {
        const documentPath = `${APP_UI_DEV_PREFIX}${framePrefix}index.html`
        const owner = sessions['signed-in']!
        const start = Date.now()
        const now = spyOn(Date, 'now').mockReturnValue(start + 300_000)
        try {
            expect(issueAppUiDevDocumentPath(sessions['other-owner']!, documentPath)).not.toBe(
                documentPath,
            )
            now.mockReturnValue(start + 601_000)
            expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
            const expiresAt = new Date(start + 650_000)
            const shortSession = { ...owner, expiresAt }
            const replacement = issueAppUiDevDocumentPath(shortSession, documentPath)
            expect(replacement).not.toBeNull()
            expect(replacement).not.toBe(documentPath)
            expect(issueAppUiDevDocumentPath(shortSession, replacement)).toBe(replacement)
            now.mockReturnValue(expiresAt.getTime())
            expect(issueAppUiDevDocumentPath(shortSession, replacement)).toBeNull()
            const replacementPrefix = replacement!.slice(
                APP_UI_DEV_PREFIX.length,
                -'index.html'.length,
            )
            expect(
                (await serve(`${replacementPrefix}assets/app.js`, { headers: script })).status,
            ).toBe(404)
        } finally {
            now.mockRestore()
        }
    })

    test('hides the preview when it is off, unsigned, queried or outside the folder', async () => {
        const cases: [string, RequestInit, number][] = [
            ['index.html', { headers: { ...iframe, cookie: 'rentnerproxy_session=expired' } }, 404],
            ['index.html', { headers: { ...iframe, cookie: 'rentnerproxy_session=viewer' } }, 404],
            [
                'index.html',
                { headers: { ...iframe, cookie: 'rentnerproxy_session=other-owner' } },
                404,
            ],
            ['index.html', { headers: { ...iframe, cookie: '' } }, 404],
            ['index.html?debug=1', { headers: iframe }, 404],
            ['index.html', { headers: { ...session, 'sec-fetch-dest': 'document' } }, 403],
            ['assets/app.js', { headers: { ...script, origin } }, 403],
            ['assets/missing.js', { headers: script }, 404],
            ['linked/outside.js', { headers: script }, 404],
            ['../outside.js', { headers: script }, 404],
            ['assets/app.js', { method: 'POST', headers: script }, 404],
        ]
        for (const [path, init, status] of cases) {
            // oxlint-disable-next-line no-await-in-loop -- Each case reads its own response.
            expect((await serveFrame(path, init)).status, path).toBe(status)
        }
        delete process.env.APP_UI_DEV_DIR
        expect((await serveFrame('index.html', { headers: iframe })).status).toBe(404)
        process.env.APP_UI_DEV_DIR = ui
        process.env.NODE_ENV = 'production'
        expect((await serveFrame('assets/app.js', { headers: script })).status).toBe(404)
    })
})

describe('app UI dev preview operations', () => {
    test('forwards a same-origin call to the dev host and returns its payload', async () => {
        const response = await call(operation('echo'))
        expect(await response.json()).toEqual({ ok: true, payload: { id: 7 } })
        expect(received).toEqual([
            {
                operationId: 'echo',
                idempotencyKey: 'key-1',
                permissionKeys: ['monitor-read'],
                payload: { id: 7 },
            },
        ])
    })

    test('keeps the request ID on a problem the dev host reports', async () => {
        expect(await (await call(operation('refuse'))).json()).toEqual({
            ok: false,
            problem: {
                requestId: 'request-1',
                status: 409,
                code: 'conflict',
                title: 'The entry changed.',
                type: 'urn:rentnerproxy:problem:conflict',
            },
        })
    })

    test('reports an unusable dev host answer as unavailable upstream', async () => {
        for (const id of ['garbage', 'moved', 'flood']) {
            // oxlint-disable-next-line no-await-in-loop -- Each case reads its own response.
            const result = (await (await call(operation(id))).json()) as {
                problem: { code: string; requestId: string }
            }
            expect(result.problem).toMatchObject({ code: 'appUnavailable', requestId: 'request-1' })
        }
        expect(redirectTargetHits).toBe(0)
    })

    test('explains the missing dev host instead of calling anything', async () => {
        delete process.env.APP_UI_DEV_API
        const result = (await (await call(operation('echo'))).json()) as {
            problem: { code: string; title: string }
        }
        expect(result.problem.code).toBe('unavailable')
        expect(result.problem.title).toContain('APP_UI_DEV_API')
        expect(received).toEqual([])
    })

    test('rejects cross-site, malformed and oversized calls before forwarding', async () => {
        const forbidden = [
            await call(operation('echo'), { origin: 'https://attacker.example.test' }),
            await call(operation('echo'), { 'sec-fetch-site': 'same-site' }),
            await serve('call', { method: 'GET', headers: { ...session, origin } }),
        ]
        for (const response of forbidden) {
            // oxlint-disable-next-line no-await-in-loop -- Each case reads its own response.
            expect(((await response.json()) as { problem: { code: string } }).problem.code).toBe(
                'scopeDenied',
            )
        }
        const invalid = [
            await call('{'),
            await call({ ...operation('echo'), extra: true }),
            await call(operation('Echo')),
            await call(operation('echo', { text: 'x'.repeat(1_048_576) })),
            // Fewer than 1 MiB characters, but more than 1 MiB of UTF-8.
            await call(operation('echo', { text: 'é'.repeat(600_000) })),
            // A small payload whose body alone exceeds 1 MiB: only the body limit refuses it.
            await call(' '.repeat(1_048_576) + JSON.stringify(operation('echo'))),
        ]
        for (const response of invalid) {
            // oxlint-disable-next-line no-await-in-loop -- Each case reads its own response.
            expect(((await response.json()) as { problem: { code: string } }).problem.code).toBe(
                'invalidRequest',
            )
        }
        expect((await call(operation('echo'), { cookie: '' })).status).toBe(404)
        expect(
            (await call(operation('echo'), { cookie: 'rentnerproxy_session=viewer' })).status,
        ).toBe(404)
        expect(received).toEqual([])
    })
})
