import { describe, expect, spyOn, test } from 'bun:test'
import { RedisClient } from 'bun'
import { APP_UI_ASSET_LEASE_MS, APP_UI_ASSET_RENEWAL_MS } from '@/config/app-ui.config.ts'
import { appUiAssetPolicy, appUiAssetType } from '@/lib/AppUi/asset-policy.ts'
import { qualifyAppRuntimePermission } from '@/server/AppRuntime/authority.server.ts'
import { appRpcLimits } from '@/server/AppRuntime/contract.ts'
import { getAdminUiSecurityHeaders } from '@/server/security-headers.ts'
import * as valkey from '@/server/Valkey/client.server.ts'
import * as access from '@/server/AppRuntime/ui/access.server.ts'
import * as transport from '@/server/AppRuntime/ui/transport.server.ts'
import {
    authorizedNativeOperations,
    resolveNativePresentation,
} from '@/server/AppRuntime/ui/native-presentation.server.ts'
import {
    appUiFrameSource,
    requireAppUiFrameGrant,
    renewAppUiAssetLease,
    serveAppUiAsset,
} from '@/server/AppRuntime/ui/assets.server.ts'
import { serveAppUiHttp } from '@/server/AppRuntime/ui/http.server.ts'
import {
    nativeAppUi,
    nativeAppUis,
    readAppUiCall,
    readAppUiJson,
    validUiPackagePath,
    type NativeAppUi,
} from '@/server/AppRuntime/ui/transport.server.ts'

const origin = 'https://appliance.example.test'
const app: NativeAppUi = {
    appId: 'rentnerproxy.greeting',
    installationId: 'greeting',
    generation: 2,
    uid: 20_001,
    archiveSha256: 'f'.repeat(64),
    name: 'Greeting',
    entrypoint: 'ui/index.html',
    slots: ['navigation'],
    permissionKeys: ['greeting-read'],
    routes: ['overview'],
    dialogs: [],
    events: [],
}
const officialGreeting: NativeAppUi = {
    ...app,
    archiveSha256: '4d7e1b3282b663cc1bf4c268d8124c2048596d99d1f112e55161c2f199199244',
    routes: ['overview', 'details'],
    dialogs: ['confirm-save'],
}
const iframe = {
    'sec-fetch-dest': 'iframe',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
}

function differentSession(): Promise<string> {
    return Promise.resolve('different-session')
}

function jsonResponse(body: BodyInit): Response {
    return new Response(body, { headers: { 'Content-Type': 'application/json' } })
}

function fixtureFrameToken(): string {
    return (
        Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64url') +
        '.' +
        Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    )
}

function nativeFrameFixture() {
    const grants = new Map<
        string,
        {
            use: 'asset' | 'rpc'
            origin: string
            sessionId: string
            expiresAt: number
            assetLease: { id: string; bootstrapExpiresAt: number }
        }
    >()
    const fetchFrame = async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
    ) => {
        expect(init).toMatchObject({ method: 'POST', unix: '/run/rentnerproxy/app-ui/web.sock' })
        const path = new URL(String(input)).pathname
        if (path === '/v1/frames/mint') {
            const body = JSON.parse(String(init?.body)) as {
                installationId: string
                generation: number
                sessionId: string
                expiresAt: number
                origin: string
            }
            expect(body).toMatchObject({
                installationId: app.installationId,
                generation: app.generation,
            })
            if (body.expiresAt <= Date.now()) return new Response(null, { status: 400 })
            const assetToken = fixtureFrameToken()
            const frameToken = fixtureFrameToken()
            const grant = {
                origin: body.origin,
                sessionId: body.sessionId,
                expiresAt: body.expiresAt,
                assetLease: {
                    id: crypto.randomUUID(),
                    bootstrapExpiresAt: Math.min(
                        body.expiresAt,
                        Date.now() + APP_UI_ASSET_LEASE_MS,
                    ),
                },
            }
            grants.set(assetToken, { ...grant, use: 'asset' })
            grants.set(frameToken, { ...grant, use: 'rpc' })
            return Response.json({ document: 'index.html', assetToken, frameToken })
        }
        expect(path).toBe('/v1/frames/open')
        const body = JSON.parse(String(init?.body)) as {
            use: string
            origin: string
            token: string
        }
        const grant = grants.get(body.token)
        if (
            !grant ||
            grant.use !== body.use ||
            grant.origin !== body.origin ||
            grant.expiresAt <= Date.now()
        )
            return new Response(null, { status: 404 })
        return Response.json({
            appId: app.appId,
            installationId: app.installationId,
            generation: app.generation,
            uid: app.uid,
            document: 'index.html',
            sessionId: grant.sessionId,
            expiresAt: grant.expiresAt,
            assetLease: grant.assetLease,
        })
    }
    return spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(fetchFrame, { preconnect: globalThis.fetch.preconnect }),
    )
}

describe('app UI asset boundary', () => {
    test('claims only installed asset frames in the parent policy', () => {
        const headers = getAdminUiSecurityHeaders('https', undefined, origin)
        const policy = headers['Content-Security-Policy']
        expect(policy).toContain('frame-src ' + origin + '/__app-ui/')
        expect(policy).toContain("frame-ancestors 'none'")
        expect(policy).not.toContain("frame-src 'self'")
        expect(headers['Cross-Origin-Opener-Policy']).toBe('same-origin')
        expect(headers['Cross-Origin-Resource-Policy']).toBe('same-origin')
        expect(getAdminUiSecurityHeaders('https')['Content-Security-Policy']).toContain(
            "frame-src 'none'",
        )
    })

    test('validates raw package paths and restricts each asset to its browser destination', () => {
        for (const path of ['../index.html', 'dir//a.js', 'a/./b', 'a/%2f/b', 'dir\\b.js', '']) {
            expect(validUiPackagePath(path)).toBe(false)
        }
        expect(validUiPackagePath('assets/de.41a.js')).toBe(true)
        expect(appUiAssetType(new Request(origin, { headers: iframe }), 'index.html', true)).toBe(
            'text/html; charset=utf-8',
        )
        const framePolicy = appUiAssetPolicy(origin, 'frame-token')
        expect(framePolicy).toContain('script-src ' + origin + '/__app-ui/frame-token/')
        expect(framePolicy).toContain("default-src 'none'")
        expect(framePolicy).toContain('sandbox allow-scripts')
        expect(framePolicy).not.toContain('allow-same-origin')
        const script = (originHeader: string) =>
            new Request(origin, {
                headers: {
                    origin: originHeader,
                    'sec-fetch-dest': 'script',
                    'sec-fetch-mode': 'cors',
                },
            })
        expect(appUiAssetType(script('null'), 'scripts/app.js', false)).toStartWith(
            'text/javascript',
        )
        expect(appUiAssetType(script(origin), 'scripts/app.js', false)).toBeNull()
        expect(appUiAssetType(script('null'), 'scripts/js', false)).toBeNull()
        expect(appUiAssetType(script('null'), 'scripts/App.JS', false)).toStartWith(
            'text/javascript',
        )
        expect(appUiAssetType(script('null'), 'files/image.svg', false)).toBeNull()
        expect(
            appUiAssetType(new Request(origin, { headers: iframe }), 'other.html', false),
        ).toBeNull()
    })

    test('binds an encrypted document URL to its origin, destination and session', async () => {
        const nativeFetch = nativeFrameFixture()
        try {
            const sessionId = crypto.randomUUID()
            const expiry = new Date(Date.now() + 60 * 60_000)
            const signal = AbortSignal.timeout(1_000)
            const { src, frameToken } = await appUiFrameSource(
                app,
                sessionId,
                expiry,
                origin,
                signal,
            )
            expect(src).not.toContain(sessionId)
            expect(src).not.toContain(frameToken)
            expect(src).toEndWith('/index.html')
            const url = new URL(src, origin)
            const assetToken = url.pathname.split('/')[2] ?? ''
            await expect(
                requireAppUiFrameGrant(frameToken, app, sessionId, origin, signal),
            ).resolves.toMatchObject({ sessionId, expiresAt: expiry.getTime() })
            await expect(
                requireAppUiFrameGrant(frameToken, app, crypto.randomUUID(), origin, signal),
            ).rejects.toMatchObject({ code: 'frameRevoked', status: 401 })
            await expect(
                requireAppUiFrameGrant(assetToken, app, sessionId, origin, signal),
            ).rejects.toMatchObject({ code: 'frameRevoked', status: 401 })
            await expect(
                requireAppUiFrameGrant(
                    frameToken,
                    { ...app, generation: app.generation + 1 },
                    sessionId,
                    origin,
                    signal,
                ),
            ).rejects.toMatchObject({ code: 'frameRevoked', status: 401 })
            await expect(
                serveAppUiAsset(new Request(url), url, origin, signal, differentSession),
            ).rejects.toMatchObject({ status: 403 })
            const embedded = new Request(url, { headers: iframe })
            await expect(
                serveAppUiAsset(
                    embedded,
                    url,
                    'https://other.example.test',
                    signal,
                    differentSession,
                ),
            ).rejects.toMatchObject({ status: 404 })
            await expect(
                serveAppUiAsset(embedded, url, origin, signal, differentSession),
            ).rejects.toMatchObject({ status: 403 })
            await expect(
                appUiFrameSource(app, sessionId, new Date(0), origin, signal),
            ).rejects.toMatchObject({ status: 400 })
        } finally {
            nativeFetch.mockRestore()
        }
    })

    test('preserves deferred assets on a renewed open frame and expires an unopened URL', async () => {
        const nativeFetch = nativeFrameFixture()
        let now = Date.UTC(2030, 0, 1)
        const clock = spyOn(Date, 'now').mockImplementation(() => now)
        const leases = new Map<string, number>()
        const client = new RedisClient('redis://127.0.0.1:1', { autoReconnect: false })
        const override = spyOn(valkey, 'getValkeyClient').mockReturnValue(client)
        const read = spyOn(client, 'get').mockImplementation(async (key) =>
            (leases.get(String(key)) ?? 0) > now ? '1' : null,
        )
        const write = spyOn(client, 'send').mockImplementation(async (command, args) => {
            expect(command).toBe('SET')
            const [key, value, expiration, ttl] = args
            expect(value).toBe('1')
            expect(expiration).toBe('PX')
            leases.set(String(key), now + Number(ttl))
            return 'OK'
        })
        const authorize = spyOn(access, 'authorizeAppUi').mockResolvedValue([])
        const loadAsset = spyOn(transport, 'nativeAppUiAsset').mockImplementation(
            async () => new Response('asset'),
        )
        try {
            const sessionId = crypto.randomUUID()
            const sessionExpiresAt = new Date(now + 2 * APP_UI_ASSET_LEASE_MS)
            const signal = new AbortController().signal
            const opened = await appUiFrameSource(app, sessionId, sessionExpiresAt, origin, signal)
            const abandoned = await appUiFrameSource(
                app,
                sessionId,
                sessionExpiresAt,
                origin,
                signal,
            )
            const document = async (src: string) => {
                const url = new URL(src, origin)
                return serveAppUiAsset(
                    new Request(url, { headers: iframe }),
                    url,
                    origin,
                    signal,
                    async () => sessionId,
                )
            }
            const imageUrl = new URL('image.png', new URL(opened.src, origin))
            const img = () =>
                serveAppUiAsset(
                    new Request(imageUrl, {
                        headers: { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' },
                    }),
                    imageUrl,
                    origin,
                    signal,
                    async () => undefined,
                )

            const entry = await document(opened.src)
            expect(entry.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
            expect(entry.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
            expect(entry.headers.has('Access-Control-Allow-Origin')).toBe(false)
            expect(read).not.toHaveBeenCalled()
            expect(write).not.toHaveBeenCalled()

            now += APP_UI_ASSET_RENEWAL_MS
            await expect(
                renewAppUiAssetLease(opened.frameToken, app, sessionId, origin, signal),
            ).resolves.toBe(true)
            now += APP_UI_ASSET_LEASE_MS - APP_UI_ASSET_RENEWAL_MS
            await expect(document(abandoned.src)).rejects.toMatchObject({ status: 404 })
            const deferredImage = await img()
            expect(deferredImage.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin')
            expect(deferredImage.headers.get('Access-Control-Allow-Origin')).toBe('null')
            expect(write).toHaveBeenCalledTimes(1)

            now += APP_UI_ASSET_RENEWAL_MS
            await expect(img()).rejects.toMatchObject({ status: 404 })
            await expect(
                renewAppUiAssetLease(opened.frameToken, app, sessionId, origin, signal),
            ).resolves.toBe(true)
            expect(write).toHaveBeenLastCalledWith('SET', [
                expect.any(String),
                '1',
                'PX',
                String(sessionExpiresAt.getTime() - now),
            ])
            await expect(img()).resolves.toMatchObject({ status: 200 })

            now = sessionExpiresAt.getTime()
            await expect(img()).rejects.toMatchObject({ status: 404 })
            await expect(
                renewAppUiAssetLease(opened.frameToken, app, sessionId, origin, signal),
            ).rejects.toMatchObject({ code: 'frameRevoked' })
            expect(write).toHaveBeenCalledTimes(2)
        } finally {
            loadAsset.mockRestore()
            authorize.mockRestore()
            write.mockRestore()
            read.mockRestore()
            override.mockRestore()
            clock.mockRestore()
            client.close()
            nativeFetch.mockRestore()
        }
    })

    test('places origin isolation headers on a bridge response', async () => {
        const url = new URL('/__app-ui/call', origin)
        const response = await serveAppUiHttp(new Request(url), url)
        expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
        expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
        expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    })
})

test('bounds both chunked and declared JSON bodies before decoding', async () => {
    const signal = AbortSignal.timeout(1_000)
    await expect(readAppUiJson(Response.json({ value: 1 }), signal)).resolves.toEqual({ value: 1 })
    await expect(readAppUiJson(jsonResponse('bad JSON'), signal)).rejects.toMatchObject({
        status: 400,
    })
    await expect(readAppUiJson(jsonResponse(new Uint8Array(8)), signal, 4)).rejects.toMatchObject({
        status: 413,
    })
    await expect(
        readAppUiJson(
            new Response('{}', {
                headers: { 'Content-Type': 'application/json', 'Content-Length': '10' },
            }),
            signal,
            4,
        ),
    ).rejects.toMatchObject({ status: 413 })
    await expect(readAppUiJson(new Response('plain text'), signal)).rejects.toMatchObject({
        status: 400,
    })
})

test('preserves native rate limiting separately from an unavailable or stale app', async () => {
    const fetch = spyOn(globalThis, 'fetch')
    const signal = AbortSignal.timeout(1_000)
    try {
        fetch.mockResolvedValueOnce(new Response(null, { status: 429 }))
        await expect(nativeAppUi(app, signal)).rejects.toMatchObject({
            code: 'rateLimited',
            status: 429,
        })
        fetch.mockResolvedValueOnce(new Response(null, { status: 412 }))
        await expect(nativeAppUi(app, signal)).rejects.toMatchObject({
            code: 'staleGeneration',
            status: 409,
        })
    } finally {
        fetch.mockRestore()
    }
})

test('keeps every readable app of the inventory and skips slots the platform does not render', async () => {
    const fetch = spyOn(globalThis, 'fetch')
    try {
        const extensions = { version: '1.0.0', extensions: [{ target: 'app.page' }] }
        fetch.mockResolvedValueOnce(
            jsonResponse(
                JSON.stringify([
                    { ...app, slots: ['navigation', 'futureSlot'], extensions },
                    { ...app, installationId: 'unreadable', routes: [] },
                    { ...app, installationId: 'second', slots: ['search'] },
                ]),
            ),
        )
        const apps = await nativeAppUis(AbortSignal.timeout(1_000))
        expect(apps.map(({ installationId, slots }) => ({ installationId, slots }))).toEqual([
            { installationId: 'greeting', slots: ['navigation'] },
            { installationId: 'second', slots: ['search'] },
        ])
        expect(apps[0]?.extensions).toEqual(extensions)
    } finally {
        fetch.mockRestore()
    }
})

test('binds Greeting compatibility to the two signed package identities and declared routes', () => {
    for (const archiveSha256 of [
        officialGreeting.archiveSha256,
        '1db86d4617764e83643ee1567367bcbd476dfff8cdb046fdfeb53f6a8b1c636a',
    ]) {
        const signed = { ...officialGreeting, archiveSha256 }
        expect(resolveNativePresentation(signed)?.pages.map(({ route }) => route)).toEqual([
            'overview',
            'details',
        ])
        expect(resolveNativePresentation({ ...signed, appId: 'example.greeting' })).toBeUndefined()
        expect(resolveNativePresentation({ ...signed, routes: ['overview'] })).toBeUndefined()
        expect(resolveNativePresentation({ ...signed, dialogs: [] })).toBeUndefined()
    }
    expect(
        resolveNativePresentation({ ...officialGreeting, archiveSha256: app.archiveSha256 }),
    ).toBeUndefined()
})

test('validates signed native layouts against registered routes, dialogs and unique fields', () => {
    const form = {
        kind: 'form' as const,
        route: 'overview',
        label: 'Settings',
        read: 'read-settings',
        write: 'save-settings',
        submitLabel: 'Save',
        confirm: 'confirm-save',
        fields: [{ field: 'value', label: 'Value' }],
    }
    const published = {
        ...app,
        appId: 'example.config',
        dialogs: ['confirm-save'],
        nativePresentation: { formatVersion: 1, pages: [form] },
    }
    expect(resolveNativePresentation(published)?.pages).toEqual([form])
    expect(
        resolveNativePresentation({
            ...published,
            nativePresentation: { formatVersion: 1, pages: [form, form] },
        }),
    ).toBeUndefined()
    expect(
        resolveNativePresentation({
            ...published,
            nativePresentation: {
                formatVersion: 1,
                pages: [{ ...form, fields: [...form.fields, ...form.fields] }],
            },
        }),
    ).toBeUndefined()
})

test('exposes only present, actor-authorized and unscoped operations to native views', async () => {
    const presentation = resolveNativePresentation(officialGreeting)
    if (!presentation) throw new Error('Missing signed Greeting view')
    const permissions = ['greeting-read', 'greeting-write'].map((permission) =>
        qualifyAppRuntimePermission(officialGreeting.appId, permission),
    )
    const signal = AbortSignal.timeout(1_000)
    const fetch = spyOn(globalThis, 'fetch')
    const readPolicy = { permissionKey: 'greeting-read' }
    const scopedWrite = {
        permissionKey: 'greeting-write',
        resource: {
            capability: { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' },
            resourceIdField: 'hostId',
        },
    }
    try {
        fetch
            .mockResolvedValueOnce(Response.json(readPolicy))
            .mockResolvedValueOnce(Response.json(scopedWrite))
        await expect(
            authorizedNativeOperations(officialGreeting, presentation, permissions, signal),
        ).resolves.toEqual(['get-greeting'])
        expect(fetch).toHaveBeenNthCalledWith(
            1,
            'http://localhost/v1/apps/greeting/2/operations/get-greeting',
            expect.objectContaining({ signal }),
        )
        expect(fetch).toHaveBeenCalledTimes(2)

        fetch
            .mockResolvedValueOnce(Response.json(readPolicy))
            .mockResolvedValueOnce(new Response(null, { status: 404 }))
        await expect(
            authorizedNativeOperations(officialGreeting, presentation, [], signal),
        ).resolves.toEqual([])

        fetch
            .mockResolvedValueOnce(Response.json(readPolicy))
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
        await expect(
            authorizedNativeOperations(officialGreeting, presentation, permissions, signal),
        ).rejects.toMatchObject({ code: 'unavailable' })
    } finally {
        fetch.mockRestore()
    }
})

test('allows room for a call envelope around an exact-size app payload', async () => {
    const value = 'x'.repeat(appRpcLimits.jsonBytes - JSON.stringify({ value: '' }).length)
    const call = {
        installationId: 'greeting',
        generation: 2,
        frameToken: 'a'.repeat(16) + '.' + 'b'.repeat(128),
        requestId: 'ui-request',
        operationId: 'read-greeting',
        idempotencyKey: 'ui-call',
    }
    const request = (payload: { value: string }) =>
        new Request(origin, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...call, payload }),
        })
    const signal = AbortSignal.timeout(1_000)
    const parsed = await readAppUiCall(request({ value }), signal)
    expect(parsed.payload.value).toBe(value)
    await expect(readAppUiCall(request({ value: value + 'x' }), signal)).rejects.toMatchObject({
        status: 413,
    })
})
