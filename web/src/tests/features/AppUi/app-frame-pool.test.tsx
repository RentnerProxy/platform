import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { APP_UI_ASSET_RENEWAL_MS } from '@/config/app-ui.config.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import type { bindAppUiFrame } from '@/lib/AppUi/session.ts'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'https://platform.test/' })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const app: AppUiSummary = {
    appId: 'test.monitoring',
    installationId: 'monitoring-installation',
    generation: 3,
    uiBridgeVersion: '1.3.0',
    name: 'Monitoring',
    routes: ['overview', 'host'],
    dialogs: [],
    slots: [],
    events: [],
    permissionKeys: ['monitoring-read'],
    hostColumns: [],
    hostActions: [
        { id: 'inspect', route: 'host', title: 'Inspect' },
        { id: 'summary', route: 'overview', title: 'Summary' },
    ],
    pages: [],
}
const request = {
    app,
    sessionId: 'session-1',
    slot: 'proxyHostTab' as const,
    hostId: '01a0a457-893a-7a46-a5ac-243e83ef9129',
    hostActionId: 'inspect',
    route: 'host',
}

const openFrame = mock(async () => ({
    ok: true as const,
    src: '/__app-ui/token/index.html',
    frameToken: 'frame-token',
}))
const call = mock(async () => ({ ok: true as const, payload: {} }))
const sessions: { close: ReturnType<typeof mock>; context: ReturnType<typeof mock> }[] = []
const bindFrame = mock((..._binding: Parameters<typeof bindAppUiFrame>) => {
    const session = { close: mock(() => {}), context: mock(() => {}) }
    sessions.push(session)
    return { sendContext: session.context, sendRemoteEvent: mock(() => {}), close: session.close }
})
await mock.module('@/lib/AppUi/session.ts', () => ({
    bindAppUiFrame: bindFrame,
    supportsRemoteRendering: () => true,
}))

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { createAppFramePool, appFrameKey } = await import('@/features/AppUi/appFramePool.ts')
const { default: AppFramePoolHost } =
    await import('@/features/AppUi/Components/AppFramePoolHost.tsx')
const { default: PooledAppFrameView } =
    await import('@/features/AppUi/Components/PooledAppFrameView.tsx')
const { toast } = await import('@rentnerkev/toasts')

const view = { current: { route: 'host', onNavigate: () => {} } }
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
    openFrame.mockClear()
    bindFrame.mockClear()
    call.mockClear()
    sessions.length = 0
    document.body.innerHTML = ''
})

describe('app frame pool', () => {
    test('a view takes the frame opened ahead for its request and closes it when it goes', async () => {
        const pool = createAppFramePool()
        pool.prewarm(request)
        const [warm] = pool.frames()
        expect(warm?.view()).toBeNull()
        // Pointing again keeps the same frame.
        pool.prewarm(request)
        expect(pool.frames()).toHaveLength(1)

        const shown = pool.adopt(request, view)
        expect(shown).toBe(warm!)
        expect(shown.view()?.route).toBe('host')
        // A frame a view shows is not opened again ahead.
        pool.prewarm(request)
        expect(pool.frames()).toEqual([shown])

        // React's development remount lets go and takes the frame back in the same task.
        pool.release(shown)
        expect(pool.adopt(request, view)).toBe(shown)
        pool.release(shown)
        await tick()
        expect(pool.frames()).toEqual([])
        // The next view starts the app fresh.
        expect(pool.adopt(request, view)).not.toBe(shown)
        pool.closeAll()
    })

    test('frames nobody shows expire, the oldest gives way, and ended ones are replaced', async () => {
        const pool = createAppFramePool({ ttlMs: 20, maxWaiting: 2 })
        for (const hostId of ['a', 'b', 'c']) pool.prewarm({ ...request, hostId })
        expect(pool.frames().map((frame) => frame.request.hostId)).toEqual(['b', 'c'])
        await tick(40)
        expect(pool.frames()).toEqual([])

        pool.prewarm(request)
        const [warm] = pool.frames()
        pool.update(warm!, { phase: 'ended', reason: 'disconnected' })
        expect(pool.frames()).toEqual([])
        const shown = pool.adopt(request, view)
        pool.update(shown, { phase: 'ended', reason: 'disconnected' })
        // A shown frame that ended stays until its view lets go, and a retry opens a new one.
        expect(pool.frames()).toEqual([shown])
        pool.release(shown)
        const retried = pool.adopt(request, { current: view.current })
        expect(retried).not.toBe(shown)
        expect(appFrameKey(retried.request)).toBe(appFrameKey(request))
        pool.closeAll()
    })
})

describe('what a frame opened ahead is for', () => {
    test('reuses a document only when the permission scope matches', () => {
        const pool = createAppFramePool()
        const scoped = { ...app, permissionKeys: ['monitoring-read', 'monitoring-manage'] }
        pool.prewarm({ ...request, app: scoped })
        const [warm] = pool.frames()
        const sameKeys = {
            ...request,
            app: { ...scoped, permissionKeys: scoped.permissionKeys.toReversed() },
        }
        expect(pool.adopt(sameKeys, view)).toBe(warm!)
        expect(pool.adopt(request, view)).not.toBe(warm!)
        pool.closeAll()
    })

    test('prunes obsolete scopes and access while keeping compatible frames warm', () => {
        const pool = createAppFramePool()
        const scoped = { ...app, permissionKeys: ['monitoring-read', 'monitoring-manage'] }
        const revokedKeys = pool.adopt({ ...request, app: scoped }, view)
        const notifyRevoked = mock(() => {})
        revokedKeys.subscribe(notifyRevoked)
        pool.prewarm({ ...request, hostActionId: 'summary', route: 'overview' })
        const [, removedAction] = pool.frames()
        pool.prewarm(request)
        const allowed = pool.frames().at(-1)
        const old = { ...app, generation: app.generation - 1 }
        const oldGeneration = pool.adopt({ ...request, app: old }, view)
        const oldSession = pool.adopt({ ...request, sessionId: 'old-session' }, view)
        const removedApp = pool.adopt(
            { ...request, app: { ...app, installationId: 'removed-installation' } },
            view,
        )

        const inventoryApp = { ...app, hostActions: app.hostActions.slice(0, 1) }
        pool.prune(request.sessionId, [inventoryApp])

        expect(pool.frames()).toEqual([allowed!])
        for (const retired of [revokedKeys, removedAction!, oldGeneration, oldSession, removedApp])
            expect(retired.state()).toEqual({ phase: 'ended', reason: 'revoked' })
        expect(notifyRevoked).toHaveBeenCalledTimes(1)
        expect(pool.adopt({ ...request, app: inventoryApp }, view)).toBe(allowed!)
        pool.closeAll()
    })

    test('retires the prior session even while the next inventory is pending', () => {
        const pool = createAppFramePool()
        const previous = pool.adopt({ ...request, sessionId: 'old-session' }, view)
        const current = pool.adopt(request, view)
        pool.prune(request.sessionId, undefined)
        expect(previous.state()).toEqual({ phase: 'ended', reason: 'revoked' })
        expect(pool.frames()).toEqual([current])
        pool.prune(request.sessionId, [])
        expect(current.state()).toEqual({ phase: 'ended', reason: 'revoked' })
        expect(pool.frames()).toEqual([])
    })

    test('a frame opened for one route is not shown for another of the same host', () => {
        const pool = createAppFramePool()
        pool.prewarm({ ...request, route: 'overview' })
        const [warm] = pool.frames()
        const shown = pool.adopt(request, view)
        expect(shown).not.toBe(warm!)
        expect(shown.request.route).toBe('host')
        // The other one still waits for its own action.
        expect(warm?.view()).toBeNull()
        pool.closeAll()
    })

    test('an app generation that draws its own document is not opened ahead again', () => {
        const pool = createAppFramePool()
        const shown = pool.adopt(request, view)
        expect(pool.rendersOwnDocument(app)).toBe(false)
        pool.update(shown, { phase: 'open', rendering: 'frame' })
        expect(pool.rendersOwnDocument(app)).toBe(true)
        // Another generation of the app may render remotely again.
        expect(pool.rendersOwnDocument({ ...app, generation: app.generation + 1 })).toBe(false)
        pool.release(shown)
        pool.closeAll()
        pool.prewarm({ ...request, hostId: 'other-host' })
        expect(pool.frames()).toEqual([])
    })
})

describe('pooled app frames in the page', () => {
    let root: ReturnType<typeof createRoot> | undefined
    afterEach(async () => {
        await act(async () => root?.unmount())
        root = undefined
    })

    test('an app opened ahead is drawn at once, speaks to the user only once shown, and closes with its view', async () => {
        const toastSpy = spyOn(toast, 'info').mockImplementation(() => '')
        const pool = createAppFramePool()
        const openDialog = mock(() => {})
        const onNavigate = mock((_route: string) => {})
        // A detached container: happy-dom does not load frame documents, and need not try.
        const container = document.createElement('div')
        root = createRoot(container)
        const render = async (shown: boolean, currentApp: AppUiSummary = app) => {
            await act(async () => {
                root!.render(
                    withTestLanguage(
                        <>
                            <AppFramePoolHost
                                pool={pool}
                                openSource={openFrame}
                                callApi={call}
                                theme="dark"
                                openDialog={openDialog}
                                cancelDialog={() => {}}
                                refresh={() => {}}
                            />
                            {shown ? (
                                <PooledAppFrameView
                                    pool={pool}
                                    request={{ ...request, app: currentApp }}
                                    theme="dark"
                                    fill
                                    onNavigate={onNavigate}
                                    onRetry={() => {}}
                                    onFrameRendering={() => {}}
                                />
                            ) : null}
                        </>,
                    ),
                )
                await tick()
            })
        }

        // The user opens the row menu: the frame opens hidden and connects.
        await act(async () => pool.prewarm(request))
        expect(appFrameKey(request)).not.toBe(appFrameKey({ ...request, hostActionId: undefined }))
        await render(false)
        expect(openFrame).toHaveBeenCalledTimes(1)
        const frame = container.querySelector('iframe')
        expect(frame?.hidden).toBe(true)
        expect(frame?.getAttribute('tabindex')).toBe('-1')
        expect(frame?.getAttribute('src')).toContain('slot=proxyHostTab')
        expect(frame?.getAttribute('src')).toContain(`hostId=${request.hostId}`)
        const callbacks = bindFrame.mock.calls[0]![3]
        let context: unknown
        await act(async () => {
            context = callbacks.onConnected('remote')
            callbacks.onRemoteMutate([
                [
                    0,
                    '~',
                    {
                        id: '1',
                        type: 1,
                        element: 'ui-text',
                        children: [{ id: '2', type: 3, data: 'Upstream healthy' }],
                    },
                    0,
                ],
            ])
        })
        expect(context).toMatchObject({ theme: 'dark', route: 'host' })
        const saved = {
            type: 'toast' as const,
            installId: app.installationId,
            installationGeneration: app.generation,
            generation: 1,
            tone: 'info' as const,
            text: 'Saved',
        }
        // Not shown yet: the bridge may not toast, and a confirmation is declined.
        expect(callbacks.mayToast?.()).toBe(false)
        const settle = mock(() => {})
        callbacks.onDialog({ dialogId: 'pause', requestId: 'r1' } as never, settle)
        expect(settle).toHaveBeenCalledWith('cancelled')

        // The dialog opens: the tree is there without a second document or a skeleton.
        await render(true)
        expect(openFrame).toHaveBeenCalledTimes(1)
        expect(bindFrame).toHaveBeenCalledTimes(1)
        expect(container.textContent).toContain('Upstream healthy')
        expect(container.querySelector('output[aria-busy="true"]')).toBeNull()
        expect(callbacks.mayToast?.()).toBe(true)
        callbacks.onToast(saved)
        expect(toastSpy).toHaveBeenCalledTimes(1)

        callbacks.onNavigate('overview')
        expect(onNavigate).toHaveBeenCalledWith('overview')
        await render(true, {
            ...app,
            hostActions: app.hostActions.filter(({ id }) => id === request.hostActionId),
            deniedHostActionRoutes: ['overview'],
        })
        callbacks.onNavigate('overview')
        expect(onNavigate).toHaveBeenCalledTimes(1)
        expect(bindFrame).toHaveBeenCalledTimes(1)

        // The view can offer a retry after the document and its bridge have been retired.
        await act(async () => callbacks.onRevoked?.('disconnected'))
        expect(container.querySelector('iframe')).toBeNull()
        expect(pool.frames()[0]?.state()).toEqual({ phase: 'ended', reason: 'disconnected' })
        expect(sessions[0]?.close).toHaveBeenCalled()

        // The dialog closes: the ended frame leaves the pool.
        await render(false)
        await act(async () => tick())
        expect(sessions[0]?.close).toHaveBeenCalled()
        expect(container.querySelector('iframe')).toBeNull()
        expect(pool.frames()).toEqual([])
    })

    test('a view without a frame ahead opens one and shows the skeleton until the app draws', async () => {
        const pool = createAppFramePool()
        // A detached container: happy-dom does not load frame documents, and need not try.
        const container = document.createElement('div')
        root = createRoot(container)
        const onFrameRendering = mock(() => {})
        await act(async () => {
            root!.render(
                withTestLanguage(
                    <>
                        <AppFramePoolHost
                            pool={pool}
                            openSource={openFrame}
                            callApi={call}
                            theme="light"
                            openDialog={() => {}}
                            cancelDialog={() => {}}
                            refresh={() => {}}
                        />
                        <PooledAppFrameView
                            pool={pool}
                            request={request}
                            theme="light"
                            fill={false}
                            onNavigate={() => {}}
                            onRetry={() => {}}
                            onFrameRendering={onFrameRendering}
                        />
                    </>,
                ),
            )
            await tick()
        })
        expect(openFrame).toHaveBeenCalledTimes(1)
        expect(container.querySelector('output[aria-busy="true"]')).not.toBeNull()
        // An app that draws its own document cannot be shown from the pool.
        await act(async () => {
            bindFrame.mock.calls[0]![3].onConnected('frame')
        })
        expect(onFrameRendering).toHaveBeenCalled()
    })

    test('renews an adopted document while it still waits for the bridge to connect', async () => {
        const pool = createAppFramePool()
        const frame = pool.adopt(request, view)
        const renewAssets = mock(async () => true)
        const container = document.createElement('div')
        root = createRoot(container)
        jest.useFakeTimers()
        try {
            await act(async () => {
                root!.render(
                    withTestLanguage(
                        <AppFramePoolHost
                            pool={pool}
                            openSource={openFrame}
                            callApi={call}
                            renewAssets={renewAssets}
                            theme="light"
                            openDialog={() => {}}
                            cancelDialog={() => {}}
                            refresh={() => {}}
                        />,
                    ),
                )
            })
            expect(frame.state().phase).toBe('opening')
            expect(container.querySelector('iframe')).not.toBeNull()
            await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RENEWAL_MS))
            expect(renewAssets).toHaveBeenCalledTimes(1)
            await act(async () => pool.update(frame, { phase: 'ended', reason: 'disconnected' }))
            await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RENEWAL_MS))
            expect(renewAssets).toHaveBeenCalledTimes(1)
        } finally {
            jest.useRealTimers()
        }
    })
})

describe('opening an app column ahead of the click', () => {
    test('a resting pointer or keyboard focus prepares the action; a passing pointer does not', async () => {
        const { default: AppHostTableCell } =
            await import('@/features/AppUi/Components/AppHostTableCell.tsx')
        const { OPEN_INTENT_DELAY_MS } = await import('@/features/AppUi/Hooks/useOpenIntent.ts')
        const onIntent = mock(() => {})
        const container = document.createElement('div')
        const root = createRoot(container)
        await act(async () => {
            root.render(
                withTestLanguage(
                    <AppHostTableCell
                        view={{ state: 'value', text: 'Healthy' }}
                        hostName="app.example.com"
                        onOpen={() => {}}
                        onIntent={onIntent}
                    />,
                ),
            )
        })
        const button = container.querySelector('button')!
        const pointer = (type: string) =>
            act(async () => {
                button.dispatchEvent(new PointerEvent(type, { bubbles: true }))
            })
        await pointer('pointerover')
        await act(async () => tick(OPEN_INTENT_DELAY_MS / 3))
        await pointer('pointerout')
        await act(async () => tick(OPEN_INTENT_DELAY_MS))
        expect(onIntent).not.toHaveBeenCalled()

        await pointer('pointerover')
        await act(async () => tick(OPEN_INTENT_DELAY_MS + 30))
        expect(onIntent).toHaveBeenCalledTimes(1)

        await act(async () => {
            button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
        })
        expect(onIntent).toHaveBeenCalledTimes(2)
        await act(async () => root.unmount())
    })
})
