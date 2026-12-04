import { expect, jest, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { UserThemeMode } from '@/config/Types/theme-config.types.ts'
import { APP_UI_ASSET_RENEWAL_MS, APP_UI_ASSET_RETRY_MS } from '@/config/app-ui.config.ts'
import type { RemoteTableCellProps } from '@/features/AppUi/Components/RemoteAppView/Types/remote-app-view.types.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import type { bindAppUiFrame } from '@/lib/AppUi/session.ts'
import type { AppLanguage } from '@/shared/Language/Types/language.types.ts'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'https://platform.test/' })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const app: AppUiSummary = {
    appId: 'test.app',
    installationId: 'test-installation',
    generation: 7,
    uiBridgeVersion: '1.2.0',
    name: 'Test app',
    routes: ['overview', 'details'],
    dialogs: [],
    slots: ['navigation'],
    events: [],
    permissionKeys: ['read'],
    hostColumns: [],
    hostActions: [],
    pages: [
        { id: 'navigation', route: 'overview', title: 'Test app', group: 'apps', icon: 'puzzle' },
    ],
}
let sessionId: string | null = 'test-session'
let theme: UserThemeMode = 'light'
let apps: AppUiSummary[] = []

const openFrame = mock(async () => ({
    ok: true as const,
    src: '/__app-ui/test-installation/index.html',
    frameToken: 'test-token',
}))
const renewFrame = mock(
    async (_request: {
        data: { installationId: string; generation: number; frameToken: string }
        signal: AbortSignal
    }) => true,
)
const context = mock(() => {})
const close = mock(() => {})
const sendRemoteEvent = mock(() => {})
const bindFrame = mock((..._binding: Parameters<typeof bindAppUiFrame>) => ({
    sendContext: context,
    sendRemoteEvent,
    close,
}))

await mock.module('@/features/AppUi/AppUiProvider.tsx', () => ({
    useAppUi: () => ({ sessionId, theme, apps }),
}))
await mock.module('@/features/AppUi/middleware.ts', () => ({
    openAppUiHandler: openFrame,
    renewAppUiAssetsHandler: renewFrame,
}))
await mock.module('@/lib/AppUi/session.ts', () => ({
    bindAppUiFrame: bindFrame,
    supportsRemoteRendering: (summary: AppUiSummary) => summary.uiBridgeVersion === '1.3.0',
}))
await mock.module(
    '@/features/AppUi/Components/RemoteAppView/Components/RemoteTableCell.tsx',
    () => ({
        default: ({ cell }: RemoteTableCellProps) => {
            if (cell === 'Render failure') throw new Error('Injected cell render failure')
            return <span>{String(cell)}</span>
        },
    }),
)

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { default: AppUiFrame } = await import('@/features/AppUi/AppUiFrame.tsx')
const { default: AppHostActionDialog } =
    await import('@/features/AppUi/Components/AppHostActionDialog.tsx')
const { toast } = await import('@rentnerkev/toasts')

test('updates app context in place and retires the frame when its access or identity changes', async () => {
    const container = document.createElement('div')
    const root = createRoot(container)
    const frame = () => container.querySelector('iframe')
    const render = async (
        route: string,
        language: AppLanguage = 'en',
        generation = app.generation,
        permissionKeys = app.permissionKeys,
    ) => {
        await act(async () => {
            root.render(
                withTestLanguage(
                    <AppUiFrame
                        app={{ ...app, generation, permissionKeys }}
                        slot="navigation"
                        route={route}
                    />,
                    language,
                ),
            )
        })
    }

    try {
        await render('overview')
        const original = frame()
        const source = original?.getAttribute('src')
        expect(original).not.toBeNull()
        expect(original?.getAttribute('sandbox')).toBe('allow-scripts')

        theme = 'dark'
        await render('details', 'de')
        expect(frame()).toBe(original)
        expect(frame()?.getAttribute('src')).toBe(source)
        expect(context).toHaveBeenLastCalledWith({
            route: 'details',
            theme: 'dark',
            locale: 'de-DE',
            permissionKeys: ['read'],
        })

        await render('overview', 'de')
        expect(frame()).toBe(original)
        expect(context).toHaveBeenLastCalledWith({
            route: 'overview',
            theme: 'dark',
            locale: 'de-DE',
            permissionKeys: ['read'],
        })

        // A permission change replaces the document, including its initial app state.
        const sent = context.mock.calls.length
        await render('overview', 'de', app.generation, ['read', 'write'])
        const expanded = frame()
        expect(expanded).not.toBeNull()
        expect(expanded).not.toBe(original)
        expect(context).toHaveBeenCalledTimes(sent + 1)
        expect(context).toHaveBeenLastCalledWith({
            route: 'overview',
            theme: 'dark',
            locale: 'de-DE',
            permissionKeys: ['read', 'write'],
        })
        await render('overview', 'de', app.generation, ['read', 'write'])
        expect(frame()).toBe(expanded)
        expect(context).toHaveBeenCalledTimes(sent + 1)
        await render('overview', 'de', app.generation, [])
        expect(frame()).not.toBe(expanded)
        expect(context).toHaveBeenLastCalledWith({
            route: 'overview',
            theme: 'dark',
            locale: 'de-DE',
            permissionKeys: [],
        })
        expect(openFrame).toHaveBeenCalledTimes(3)
        expect(bindFrame).toHaveBeenCalledTimes(3)
        expect(close).toHaveBeenCalledTimes(2)

        await render('overview', 'de', 8)
        const updated = frame()
        expect(updated).not.toBeNull()
        expect(updated).not.toBe(original)
        expect(openFrame).toHaveBeenCalledTimes(4)
        expect(close).toHaveBeenCalledTimes(3)

        sessionId = 'other-session'
        await render('overview', 'de', 8)
        expect(frame()).not.toBeNull()
        expect(frame()).not.toBe(updated)
        expect(openFrame).toHaveBeenCalledTimes(5)
        expect(close).toHaveBeenCalledTimes(4)

        sessionId = null
        await render('overview', 'de', 8)
        expect(frame()).toBeNull()
        expect(openFrame).toHaveBeenCalledTimes(5)
        expect(close).toHaveBeenCalledTimes(5)
    } finally {
        await act(async () => root.unmount())
    }
})

test('renews a live document in place, retries and stops on unmount', async () => {
    sessionId = 'test-session'
    renewFrame.mockClear()
    renewFrame.mockResolvedValueOnce(false)
    const container = document.createElement('div')
    const root = createRoot(container)
    jest.useFakeTimers()
    try {
        await act(async () => {
            root.render(withTestLanguage(<AppUiFrame app={app} slot="navigation" />, 'en'))
        })
        const original = container.querySelector('iframe')
        expect(original).not.toBeNull()
        await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RENEWAL_MS))
        expect(renewFrame).toHaveBeenCalledTimes(1)
        expect(renewFrame.mock.calls[0]?.[0].data).toEqual({
            installationId: app.installationId,
            generation: app.generation,
            frameToken: 'test-token',
        })
        await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RETRY_MS))
        expect(renewFrame).toHaveBeenCalledTimes(2)
        expect(container.querySelector('iframe')).toBe(original)
    } finally {
        await act(async () => root.unmount())
        try {
            expect(renewFrame.mock.calls[1]?.[0].signal.aborted).toBe(true)
            await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RENEWAL_MS))
            expect(renewFrame).toHaveBeenCalledTimes(2)
        } finally {
            jest.useRealTimers()
        }
    }
})

test('a host action dialog ignores navigation to a refused route', async () => {
    sessionId = 'test-session'
    const dialogApp: AppUiSummary = {
        ...app,
        routes: ['overview', 'details', 'settings'],
        hostActions: [{ id: 'inspect', route: 'overview', title: 'Inspect host' }],
        deniedRoutes: ['overview'],
        deniedHostActionRoutes: ['settings'],
    }
    apps = [dialogApp]
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)

    try {
        await act(async () => {
            root.render(
                withTestLanguage(
                    <AppHostActionDialog
                        open
                        installationId={dialogApp.installationId}
                        actionId="inspect"
                        hostId="2f9c4b1e-6a3d-4e8f-9b7c-0d1e2f3a4b5c"
                        hostDomains={['app.example.test']}
                        onOpenChange={() => {}}
                    />,
                ),
            )
        })
        const callbacks = bindFrame.mock.calls.at(-1)?.[3]
        if (!callbacks) throw new Error('The dialog frame was not bound.')
        expect(callbacks.onConnected('frame').route).toBe('overview')

        await act(async () => callbacks.onNavigate('details'))
        expect(context).toHaveBeenLastCalledWith(expect.objectContaining({ route: 'details' }))

        const contextCount = context.mock.calls.length
        await act(async () => callbacks.onNavigate('settings'))
        expect(context).toHaveBeenCalledTimes(contextCount)
    } finally {
        await act(async () => root.unmount())
        container.remove()
        apps = []
    }
})

test('keeps a remotely rendered app in its hidden frame and draws its tree', async () => {
    sessionId = 'test-session'
    const container = document.createElement('div')
    const root = createRoot(container)
    const frame = () => container.querySelector('iframe')
    const success = spyOn(toast, 'success').mockImplementation(() => 'toast')
    const render = async (uiBridgeVersion: string) => {
        await act(async () => {
            root.render(withTestLanguage(<AppUiFrame app={{ ...app, uiBridgeVersion }} />))
        })
        const callbacks = bindFrame.mock.calls.at(-1)?.[3]
        if (!callbacks) throw new Error('The frame was not bound.')
        return callbacks
    }

    try {
        const callbacks = await render('1.3.0')
        // Until the handshake says how the app renders, its frame stays hidden.
        expect(frame()?.hidden).toBe(true)
        expect(frame()?.getAttribute('aria-hidden')).toBe('true')
        expect(frame()?.getAttribute('tabindex')).toBe('-1')
        expect(container.textContent).toContain('Loading app…')

        await act(async () => {
            callbacks.onConnected('remote')
        })
        expect(frame()?.hidden).toBe(true)
        let accepted = false
        await act(async () => {
            accepted = callbacks.onRemoteMutate([
                [
                    0,
                    '~',
                    {
                        id: '1',
                        type: 1,
                        element: 'ui-button',
                        properties: { label: 'Check now' },
                        eventListeners: { press: true },
                        children: [],
                    },
                    0,
                ],
            ])
        })
        expect(accepted).toBe(true)
        const button = container.querySelector('button')
        expect(button?.textContent).toBe('Check now')
        await act(async () => button?.click())
        expect(sendRemoteEvent).toHaveBeenCalledWith('1', 'press', {})
        expect(callbacks.onRemoteMutate([[2, '1', 'Not text']])).toBe(false)

        callbacks.onToast({
            type: 'toast',
            installId: app.installationId,
            installationGeneration: app.generation,
            generation: 1,
            tone: 'success',
            heading: 'Saved',
            text: 'The policy was saved.',
        })
        expect(success).toHaveBeenCalledWith('The policy was saved.', {
            title: 'Test app · Saved',
        })

        // A new generation mounts a new frame; this one keeps drawing itself.
        await act(async () => root.unmount())
        const next = createRoot(container)
        await act(async () => {
            next.render(
                withTestLanguage(
                    <AppUiFrame app={{ ...app, uiBridgeVersion: '1.3.0', generation: 9 }} />,
                ),
            )
        })
        const frameCallbacks = bindFrame.mock.calls.at(-1)?.[3]
        await act(async () => {
            frameCallbacks?.onConnected('frame')
        })
        expect(frame()?.className).toContain('block')
        expect(frame()?.hasAttribute('aria-hidden')).toBe(false)
        await act(async () => next.unmount())
    } finally {
        success.mockRestore()
    }
})

function findBinding(id: string) {
    const binding = bindFrame.mock.calls.findLast((call) => call[2].installationId === id)
    if (!binding) throw new Error('The app frame was not bound.')
    return binding
}

test('retires only the app frame with a render error and opens a fresh frame on retry', async () => {
    sessionId = 'test-session'
    const container = document.createElement('div')
    const root = createRoot(container, { onCaughtError: () => undefined })
    try {
        await act(async () =>
            root.render(
                withTestLanguage(
                    <>
                        <button type="button">Host action</button>
                        <section aria-label="Failing app">
                            <AppUiFrame app={{ ...app, uiBridgeVersion: '1.3.0' }} />
                        </section>
                        <section aria-label="Other app">
                            <AppUiFrame
                                app={{
                                    ...app,
                                    installationId: 'other-installation',
                                    uiBridgeVersion: '1.3.0',
                                }}
                            />
                        </section>
                    </>,
                ),
            ),
        )
        const failing = findBinding(app.installationId)
        const other = findBinding('other-installation')
        const previousCloses = close.mock.calls.length
        let accepted = false
        await act(async () => {
            failing[3].onConnected('remote')
            other[3].onConnected('remote')
            other[3].onRemoteMutate([
                [
                    0,
                    '~',
                    {
                        id: '2',
                        type: 1,
                        element: 'ui-button',
                        children: [],
                        properties: { label: 'Other app action' },
                        eventListeners: { press: true },
                    },
                    0,
                ],
            ])
            accepted = failing[3].onRemoteMutate([
                [
                    0,
                    '~',
                    {
                        id: '1',
                        type: 1,
                        element: 'ui-data-table',
                        children: [],
                        properties: {
                            columns: [{ id: 'status', header: 'Status', kind: 'text' }],
                            rows: [{ id: 'first', cells: { status: 'Render failure' } }],
                        },
                    },
                    0,
                ],
            ])
        })

        const failedSection = container.querySelector('[aria-label="Failing app"]')
        const otherSection = container.querySelector('[aria-label="Other app"]')
        expect(accepted).toBe(true)
        expect(failedSection?.textContent).toContain('This app is currently unavailable.')
        expect(failedSection?.querySelector('iframe')).toBeNull()
        expect(close).toHaveBeenCalledTimes(previousCloses + 1)
        expect(container.textContent).toContain('Host action')
        await act(async () => otherSection?.querySelector('button')?.click())
        expect(sendRemoteEvent).toHaveBeenLastCalledWith('2', 'press', {})

        await act(async () => failedSection?.querySelector('button')?.click())
        expect(failedSection?.querySelector('iframe')).not.toBeNull()
        expect(findBinding(app.installationId)[1]).not.toBe(failing[1])
        expect(findBinding('other-installation')).toBe(other)
    } finally {
        await act(async () => root.unmount())
    }
})
