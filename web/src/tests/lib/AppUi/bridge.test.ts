import { describe, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { appUiMessage, isAppUiPayload, type AppUiRendering } from '@/lib/AppUi/bridge.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import { bindAppUiFrame, type AppUiRevocation } from '@/lib/AppUi/session.ts'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()

const app: AppUiSummary = {
    appId: 'test.app',
    installationId: 'test-installation',
    generation: 7,
    uiBridgeVersion: '1.0.0',
    name: 'Test app',
    routes: ['overview', 'details'],
    dialogs: ['confirm-save'],
    slots: ['navigation'],
    events: [],
    permissionKeys: [],
    hostColumns: [],
    hostActions: [],
    pages: [
        { id: 'navigation', route: 'overview', title: 'Test app', group: 'apps', icon: 'puzzle' },
    ],
}

function nextMessage(port: MessagePort): Promise<MessageEvent<unknown>> {
    return new Promise((resolve) => {
        port.addEventListener('message', resolve, { once: true })
        port.start()
    })
}

function dispatchReady(
    port: MessagePort,
    source: MessageEventSource | null,
    origin: string,
    nonce: string,
) {
    window.dispatchEvent(
        new MessageEvent('message', {
            source,
            origin,
            data: { type: 'runtime:ready', nonce },
            ports: [port],
        }),
    )
}

describe('app UI document binding', () => {
    test.each(['disconnected', 'revoked'] as const)(
        'requires a loaded, acknowledged document and closes when %s',
        async (reason) => {
            const frame = Object.assign(new EventTarget(), { contentWindow: window })
            const boundFrame = frame as unknown as HTMLIFrameElement
            const active = new MessageChannel()
            const sendBootstrap = spyOn(active.port2, 'postMessage')
            const spoof = new MessageChannel()
            const navigate = mock((_route: string) => {})
            const dialog = mock(() => {})
            const revoked = Promise.withResolvers<AppUiRevocation>()
            const onRevoked = mock(revoked.resolve)
            const onApiRequest = mock(async (request: { requestId: string }) => {
                if (request.requestId === 'request-revoked')
                    return {
                        ok: false as const,
                        problem: {
                            type: 'urn:rentnerproxy:problem:frameRevoked',
                            title: 'Frame revoked',
                            status: 401,
                            code: 'frameRevoked',
                            requestId: request.requestId,
                        },
                    }
                return { ok: true as const, payload: { greeting: 'Hello' } }
            })
            const bridge = bindAppUiFrame(boundFrame, 'frame-nonce', app, {
                onConnected: () => ({
                    theme: 'dark',
                    locale: 'en-US',
                    route: 'overview',
                    permissionKeys: ['read'],
                }),
                onNavigate: navigate,
                onDialog: dialog,
                onApiRequest,
                onRemoteMutate: () => false,
                onToast: () => {},
                onRevoked,
            })
            let session: MessagePort | undefined
            try {
                dispatchReady(spoof.port2, null, 'null', 'frame-nonce')
                dispatchReady(spoof.port2, window, 'https://platform.test', 'frame-nonce')
                dispatchReady(spoof.port2, window, 'null', 'wrong-nonce')
                dispatchReady(active.port2, window, 'null', 'frame-nonce')
                expect(sendBootstrap).not.toHaveBeenCalled()
                frame.dispatchEvent(new Event('load'))
                expect(sendBootstrap).toHaveBeenCalledTimes(1)

                const binding = {
                    installId: app.installationId,
                    installationGeneration: app.generation,
                    generation: 1,
                }
                const bootstrap = await nextMessage(active.port1)
                expect(bootstrap.data).toEqual({
                    type: 'runtime:bootstrap',
                    bridgeVersion: '1.0.0',
                    ...binding,
                })
                session = bootstrap.ports[0]!
                session.postMessage({ type: 'connected', ...binding, generation: 2 }, [])
                session.postMessage({ type: 'navigate', ...binding, route: 'details' }, [])
                session.postMessage(
                    {
                        type: 'dialog',
                        ...binding,
                        dialogId: 'confirm-save',
                        requestId: 'early-dialog',
                    },
                    [],
                )
                session.postMessage(
                    {
                        type: 'apiRequest',
                        ...binding,
                        operationId: 'read',
                        requestId: 'early-request',
                        idempotencyKey: 'early-key',
                        payload: {},
                    },
                    [],
                )
                session.postMessage({ type: 'connected', ...binding }, [])
                expect((await nextMessage(session)).data).toEqual({
                    type: 'context',
                    ...binding,
                    theme: 'dark',
                    locale: 'en-US',
                    route: 'overview',
                    ready: true,
                })
                expect(navigate).not.toHaveBeenCalled()
                expect(dialog).not.toHaveBeenCalled()
                expect(onApiRequest).not.toHaveBeenCalled()
                session.postMessage(
                    { type: 'navigate', ...binding, generation: 2, route: 'details' },
                    [],
                )
                session.postMessage(
                    { type: 'navigate', ...binding, installationGeneration: 6, route: 'details' },
                    [],
                )
                session.postMessage({ type: 'navigate', ...binding, route: 'unauthorized' }, [])
                session.postMessage({ type: 'navigate', ...binding, route: 'details' }, [])
                session.postMessage(
                    {
                        type: 'apiRequest',
                        ...binding,
                        operationId: 'read',
                        requestId: 'request-1',
                        idempotencyKey: 'read-1',
                        payload: {},
                    },
                    [],
                )
                expect((await nextMessage(session)).data).toEqual({
                    type: 'apiResult',
                    ...binding,
                    requestId: 'request-1',
                    result: { ok: true, payload: { greeting: 'Hello' } },
                })
                expect(navigate.mock.calls).toEqual([['details']])
                expect(onApiRequest).toHaveBeenCalledTimes(1)

                if (reason === 'revoked') {
                    session.postMessage(
                        {
                            type: 'apiRequest',
                            ...binding,
                            operationId: 'read',
                            requestId: 'request-revoked',
                            idempotencyKey: 'revoked-key',
                            payload: {},
                        },
                        [],
                    )
                } else {
                    frame.dispatchEvent(new Event('load'))
                }
                expect(await revoked.promise).toBe(reason)
                bridge.close()
                expect(onRevoked.mock.calls).toEqual([[reason]])
            } finally {
                sendBootstrap.mockRestore()
                bridge.close()
                for (const port of [active.port1, active.port2, spoof.port1, spoof.port2, session])
                    port?.close()
            }
        },
    )

    test.each([
        { uiBridgeVersion: '1.2.0', sends: true },
        { uiBridgeVersion: '1.2.1', sends: true },
        // A string comparison would put 1.10.0 before 1.2.0.
        { uiBridgeVersion: '1.10.0', sends: true },
        { uiBridgeVersion: '1.1.0', sends: false },
        // The server reports a generation stored without a bridge version as 1.0.0.
        { uiBridgeVersion: '1.0.0', sends: false },
        { uiBridgeVersion: '1.2', sends: false },
    ])(
        'sends permission keys to UI bridge $uiBridgeVersion: $sends',
        async ({ uiBridgeVersion, sends }) => {
            const frame = Object.assign(new EventTarget(), { contentWindow: window })
            const active = new MessageChannel()
            const permissionKeys = ['write', 'read', 'write', 'a0', 'a-b']
            const context = { theme: 'light' as const, locale: 'en', route: 'overview' }
            const bridge = bindAppUiFrame(
                frame as unknown as HTMLIFrameElement,
                'frame-nonce',
                { ...app, uiBridgeVersion },
                {
                    onConnected: () => ({ ...context, permissionKeys }),
                    onNavigate: () => {},
                    onDialog: () => {},
                    onApiRequest: async () => ({ ok: true as const, payload: {} }),
                    onRemoteMutate: () => false,
                    onToast: () => {},
                    onRevoked: () => {},
                },
            )
            let session: MessagePort | undefined
            try {
                dispatchReady(active.port2, window, 'null', 'frame-nonce')
                frame.dispatchEvent(new Event('load'))
                const bootstrap = await nextMessage(active.port1)
                // The bootstrap names the bridge protocol 1.0.0 whatever the app negotiated.
                expect(bootstrap.data).toMatchObject({ bridgeVersion: '1.0.0' })
                session = bootstrap.ports[0]!
                const binding = {
                    installId: app.installationId,
                    installationGeneration: app.generation,
                    generation: 1,
                }
                const expected = (keys: string[]) => ({
                    type: 'context',
                    ...binding,
                    ...context,
                    ...(sends && { permissionKeys: keys }),
                    ready: true,
                })

                session.postMessage({ type: 'connected', ...binding }, [])
                // Unique and in ASCII order: '-' sorts before digits, digits before letters.
                expect((await nextMessage(session)).data).toEqual(
                    expected(['a-b', 'a0', 'read', 'write']),
                )

                // A change of the user's keys while the frame is open sends the context again.
                bridge.sendContext({ ...context, permissionKeys: ['read'] })
                expect((await nextMessage(session)).data).toEqual(expected(['read']))

                // An empty array tells a 1.2.0 app that the user holds none of the keys.
                bridge.sendContext({ ...context, permissionKeys: [] })
                expect((await nextMessage(session)).data).toEqual(expected([]))
            } finally {
                bridge.close()
                for (const port of [active.port1, active.port2, session]) port?.close()
            }
        },
    )

    test('bounds JSON before serializing structured clones', () => {
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        expect(isAppUiPayload({ empty: {}, values: ['✓', 1, null] })).toBe(true)
        expect(isAppUiPayload(cyclic)).toBe(false)
        expect(isAppUiPayload({ value: new Map() })).toBe(false)
        expect(isAppUiPayload({ value: '\ud800' })).toBe(false)
        expect(isAppUiPayload({ value: '€'.repeat(350_000) })).toBe(false)
    })
})

describe('app UI remote rendering', () => {
    const binding = { installId: app.installationId, installationGeneration: 7, generation: 1 }
    const batch = [[0, '~', { id: '1', type: 1, element: 'ui-stack', children: [] }, 0]]

    async function connect(
        uiBridgeVersion: string,
        rendering: string | undefined,
        callbacks: Partial<Parameters<typeof bindAppUiFrame>[3]> = {},
        beforeHandshake?: (session: MessagePort) => void,
    ) {
        const frame = Object.assign(new EventTarget(), { contentWindow: window })
        const active = new MessageChannel()
        const onConnected = mock((_rendering: AppUiRendering) => ({
            theme: 'light' as const,
            locale: 'en',
            route: 'overview',
            permissionKeys: [],
        }))
        const bridge = bindAppUiFrame(
            frame as unknown as HTMLIFrameElement,
            'frame-nonce',
            { ...app, uiBridgeVersion },
            {
                onConnected,
                onNavigate: () => {},
                onDialog: () => {},
                onApiRequest: async () => ({ ok: true as const, payload: {} }),
                onRemoteMutate: () => true,
                onToast: () => {},
                onRevoked: () => {},
                ...callbacks,
            },
        )
        dispatchReady(active.port2, window, 'null', 'frame-nonce')
        frame.dispatchEvent(new Event('load'))
        const session = (await nextMessage(active.port1)).ports[0]!
        beforeHandshake?.(session)
        session.postMessage({ type: 'connected', ...binding, ...(rendering && { rendering }) }, [])
        await nextMessage(session)
        return {
            bridge,
            session,
            onConnected,
            [Symbol.dispose]() {
                bridge.close()
                for (const port of [active.port1, active.port2, session]) port.close()
            },
        }
    }

    test.each([
        { uiBridgeVersion: '1.3.0', rendering: 'remote', expected: 'remote' },
        { uiBridgeVersion: '1.10.0', rendering: 'remote', expected: 'remote' },
        { uiBridgeVersion: '1.3.0', rendering: 'frame', expected: 'frame' },
        { uiBridgeVersion: '1.3.0', rendering: undefined, expected: 'frame' },
        // An older bridge never draws remotely, whatever its document claims.
        { uiBridgeVersion: '1.2.0', rendering: 'remote', expected: 'frame' },
    ])(
        'renders UI bridge $uiBridgeVersion with $rendering as $expected',
        async ({ uiBridgeVersion, rendering, expected }) => {
            using connection = await connect(uiBridgeVersion, rendering)
            expect(connection.onConnected).toHaveBeenCalledWith(expected)
        },
    )

    test('checks the handshake and renderer before parsing a message payload', async () => {
        const parse = spyOn(appUiMessage, 'safeParse')
        try {
            const mutation = { type: 'remote:mutate', ...binding, records: batch }
            const navigated = Promise.withResolvers<void>()
            using connection = await connect(
                '1.3.0',
                'frame',
                { onNavigate: () => navigated.resolve() },
                (session) => session.postMessage(mutation, []),
            )
            const navigate = { type: 'navigate', ...binding, route: 'details' }
            connection.session.postMessage(mutation, [])
            connection.session.postMessage(navigate, [])
            await navigated.promise
            expect(parse.mock.calls.map(([message]) => message)).toEqual([
                { type: 'connected', ...binding, rendering: 'frame' },
                navigate,
            ])
        } finally {
            parse.mockRestore()
        }
    })

    test('retires only the frame sending repeated invalid messages', async () => {
        const revoked = Promise.withResolvers<AppUiRevocation>()
        const navigated = Promise.withResolvers<void>()
        using invalid = await connect('1.3.0', 'remote', { onRevoked: revoked.resolve })
        using healthy = await connect('1.3.0', 'remote', {
            onNavigate: () => navigated.resolve(),
        })

        for (let index = 0; index < 4; index += 1)
            invalid.session.postMessage({ type: 'toast', ...binding, tone: 'info', text: 1 }, [])
        expect(await revoked.promise).toBe('disconnected')

        healthy.session.postMessage({ type: 'navigate', ...binding, route: 'details' }, [])
        await navigated.promise
    })

    test('hands remote batches to the tree under their own budget and retires on a rejected one', async () => {
        const applied = Promise.withResolvers<void>()
        const revoked = Promise.withResolvers<AppUiRevocation>()
        let calls = 0
        const onRemoteMutate = mock((records: readonly unknown[]) => {
            calls += 1
            expect(records).toEqual(batch)
            if (calls === 80) applied.resolve()
            return calls <= 80
        })
        using connection = await connect('1.3.0', 'remote', {
            onRemoteMutate,
            onRevoked: revoked.resolve,
        })
        // More batches than the 64 messages other kinds may send in a window.
        for (let index = 0; index < 80; index += 1)
            connection.session.postMessage(
                { type: 'remote:mutate', ...binding, records: batch },
                [],
            )
        await applied.promise

        connection.session.postMessage({ type: 'remote:mutate', ...binding, records: [] }, [])
        connection.session.postMessage({ type: 'remote:mutate', ...binding, records: batch }, [])
        expect(await revoked.promise).toBe('disconnected')
        // The empty batch failed the message schema before it reached the tree.
        expect(onRemoteMutate).toHaveBeenCalledTimes(81)
    })

    test('ignores batches of a frame-rendered app and limits toasts', async () => {
        const onRemoteMutate = mock(() => true)
        const onToast = mock(() => {})
        const navigated = Promise.withResolvers<void>()
        using connection = await connect('1.3.0', 'frame', {
            onRemoteMutate,
            onToast,
            onNavigate: () => navigated.resolve(),
        })
        connection.session.postMessage({ type: 'remote:mutate', ...binding, records: batch }, [])
        for (let index = 0; index < 5; index += 1)
            connection.session.postMessage(
                { type: 'toast', ...binding, tone: 'success', text: `Saved ${index}` },
                [],
            )
        connection.session.postMessage(
            { type: 'toast', ...binding, tone: 'info', text: 'Line\nbreak' },
            [],
        )
        // Messages arrive in order, so the navigation proves the ones before it were handled.
        connection.session.postMessage({ type: 'navigate', ...binding, route: 'details' }, [])
        await navigated.promise
        expect(onRemoteMutate).not.toHaveBeenCalled()
        expect(onToast).toHaveBeenCalledTimes(3)
        expect(onToast).toHaveBeenCalledWith({
            type: 'toast',
            ...binding,
            tone: 'success',
            text: 'Saved 0',
        })
    })

    test('drops toasts the platform may not show yet without using the budget', async () => {
        const onToast = mock(() => {})
        let shown = false
        const navigated = Promise.withResolvers<void>()
        const later = Promise.withResolvers<void>()
        using connection = await connect('1.3.0', 'remote', {
            onToast,
            mayToast: () => shown,
            onNavigate: (route: string) => (route === 'details' ? navigated : later).resolve(),
        })
        const toast = (text: string) =>
            connection.session.postMessage({ type: 'toast', ...binding, tone: 'info', text }, [])
        for (let index = 0; index < 5; index += 1) toast(`Hidden ${index}`)
        connection.session.postMessage({ type: 'navigate', ...binding, route: 'details' }, [])
        await navigated.promise
        expect(onToast).not.toHaveBeenCalled()

        shown = true
        for (let index = 0; index < 3; index += 1) toast(`Shown ${index}`)
        connection.session.postMessage({ type: 'navigate', ...binding, route: 'overview' }, [])
        await later.promise
        expect(onToast).toHaveBeenCalledTimes(3)
    })

    test('ignores toasts of older bridges', async () => {
        const onToast = mock(() => {})
        const navigated = Promise.withResolvers<void>()
        using connection = await connect('1.2.0', undefined, {
            onToast,
            onNavigate: () => navigated.resolve(),
        })
        connection.session.postMessage({ type: 'toast', ...binding, tone: 'error', text: 'x' }, [])
        connection.session.postMessage({ type: 'navigate', ...binding, route: 'details' }, [])
        await navigated.promise
        expect(onToast).not.toHaveBeenCalled()
    })

    test('sends remote events to a remotely rendered app', async () => {
        using connection = await connect('1.3.0', 'remote')
        connection.bridge.sendRemoteEvent('3', 'select', { id: 'restart' })
        expect((await nextMessage(connection.session)).data).toEqual({
            type: 'remote:event',
            ...binding,
            node: '3',
            event: 'select',
            detail: { id: 'restart' },
        })
    })
})
