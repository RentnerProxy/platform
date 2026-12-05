import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import {
    environmentManager,
    focusManager,
    QueryClient,
    QueryClientProvider,
} from '@tanstack/react-query'
import type { Root } from 'react-dom/client'
import { APP_UI_ASSET_RENEWAL_MS, APP_UI_ASSET_RETRY_MS } from '@/config/app-ui.config.ts'
import type { AppFrameViewProps } from '@/features/AppUi/Types/app-frame-view.types.ts'
import type { AppUiDevPreviewStatus } from '@/features/AppUiDevPreview/Types/app-ui-dev-preview.types.ts'
import type { AppUiDevPreviewSearch } from '@/features/AppUiDevPreview/validation.ts'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'https://platform.test/' })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const documentPath = '/__app-ui/dev-preview/test-ticket/index.html'
const available = { directory: '/work/app/ui', api: null, documentPath }
let status: AppUiDevPreviewStatus = available
const frames: AppFrameViewProps[] = []
const openDialog = mock((_dialog: { mount: string; dialogId: string; appName: string }) => {})
const cancelDialog = mock((_mount: string) => {})

let statusFails = false
const readStatus = mock(async (_options: { data: { documentPath: string | null } }) => {
    if (statusFails) throw new Error('The dev server is restarting')
    return status
})
await mock.module('@/features/AppUiDevPreview/middleware.ts', () => ({
    readAppUiDevPreviewStatusHandler: readStatus,
}))
await mock.module('@/features/AppUi/AppUiProvider.tsx', () => ({
    useAppUi: () => ({ theme: 'dark', openDialog, cancelDialog }),
}))
await mock.module('@/features/AppUi/Components/AppFrameView.tsx', () => ({
    default: (props: AppFrameViewProps) => {
        frames.push(props)
        return <output data-frame={props.source.url} />
    },
}))

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { default: AppUiDevPreviewPage } = await import('@/features/AppUiDevPreview/index.tsx')
const { appUiDevPreviewSearch } = await import('@/features/AppUiDevPreview/validation.ts')

const defaults = appUiDevPreviewSearch.parse({})
let root: Root
let container: HTMLDivElement
let search: AppUiDevPreviewSearch
const changes: AppUiDevPreviewSearch[] = []
const originalFetch = globalThis.fetch

async function render(next: AppUiDevPreviewSearch = search, fakeTimers = false) {
    search = next
    const client = new QueryClient()
    await act(async () => {
        root.render(
            withTestLanguage(
                <QueryClientProvider client={client}>
                    <AppUiDevPreviewPage
                        search={search}
                        onSearchChange={(value) => {
                            changes.push(value)
                            search = value
                        }}
                    />
                </QueryClientProvider>,
            ),
        )
    })
    await act(async () => {
        if (fakeTimers) jest.advanceTimersByTime(1)
        else await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

function frame() {
    const last = frames.at(-1)
    if (!last) throw new Error('No app frame was drawn')
    return last
}

async function click(element: Element | null | undefined) {
    if (!element) throw new Error('Nothing to click')
    await act(async () => {
        element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await Promise.resolve()
    })
}

function button(text: string) {
    return [...document.querySelectorAll('button')].find((item) => item.textContent === text)
}

async function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
        setter?.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
        await Promise.resolve()
    })
}

beforeEach(() => {
    status = available
    statusFails = false
    readStatus.mockClear()
    frames.length = 0
    changes.length = 0
    openDialog.mockClear()
    cancelDialog.mockClear()
    document.body.innerHTML = ''
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    search = { ...defaults, routes: 'overview,details', keys: 'monitor-read', dialogs: 'confirm' }
})

afterEach(async () => {
    globalThis.fetch = originalFetch
    await act(async () => root.unmount())
})

describe('app UI dev preview settings', () => {
    test('fall back to a working preview for anything malformed', () => {
        expect(defaults).toEqual({
            surface: 'page',
            bridge: '1.3.0',
            routes: 'overview',
            keys: '',
            dialogs: '',
            name: 'App preview',
        })
        expect(
            appUiDevPreviewSearch.parse({
                surface: 'popup',
                bridge: '2.0.0',
                routes: 'Bad Route',
                route: '../x',
                keys: 'Monitor',
                dialogs: 'a,,b',
                name: '   ',
                host: 'Not A Host!',
            }),
        ).toEqual({ ...defaults, route: undefined, host: undefined })
    })
})

describe('app UI dev preview page', () => {
    test('draws the local build as an installed app page', async () => {
        await render()
        const current = frame()
        expect(current.slot).toBe('navigation')
        expect(current.source).toEqual({
            nonce: 'dev-1-test-ticket',
            url: `${documentPath}#nonce=dev-1-test-ticket&slot=navigation`,
        })
        expect(current.theme).toBe('dark')
        expect(current.route).toBe('overview')
        expect(current.app).toMatchObject({
            appId: 'dev.preview',
            uiBridgeVersion: '1.3.0',
            name: 'App preview',
            routes: ['overview', 'details'],
            dialogs: ['confirm'],
            permissionKeys: ['monitor-read'],
            slots: ['navigation'],
        })
        expect(document.body.textContent).toContain('Set APP_UI_DEV_API')

        await act(async () => current.onNavigate('details'))
        expect(changes.at(-1)?.route).toBe('details')
        await render()
        expect(frame().route).toBe('details')
        expect(frame().source.nonce).toBe('dev-1-test-ticket')
    })

    test('renews the running frame without losing the draft, then remounts for a replacement ticket', async () => {
        const isServer = environmentManager.isServer()
        environmentManager.setIsServer(() => false)
        jest.useFakeTimers()
        try {
            await render(search, true)
            const original = container.querySelector('[data-frame]')
            expect(original).not.toBeNull()
            expect(readStatus).toHaveBeenLastCalledWith({ data: { documentPath: null } })
            const name = container.querySelector<HTMLInputElement>('input[name="name"]')!
            await setInputValue(name, 'Unsaved name')

            focusManager.setFocused(false)
            statusFails = true
            await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RENEWAL_MS))
            expect(readStatus).toHaveBeenLastCalledWith({ data: { documentPath } })
            statusFails = false
            await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RETRY_MS))
            expect(readStatus).toHaveBeenCalledTimes(3)
            expect(container.querySelector('[data-frame]')).toBe(original)
            expect(name.value).toBe('Unsaved name')

            const replacement = '/__app-ui/dev-preview/replacement/index.html'
            status = { ...available, documentPath: replacement }
            await act(async () => jest.advanceTimersByTime(APP_UI_ASSET_RENEWAL_MS))
            await act(async () => jest.advanceTimersByTime(1))
            const replaced = container.querySelector('[data-frame]')
            expect(replaced).not.toBeNull()
            expect(replaced).not.toBe(original)
            expect(replaced?.getAttribute('data-frame')).toStartWith(`${replacement}#`)
            expect(name.value).toBe('Unsaved name')
        } finally {
            jest.useRealTimers()
            environmentManager.setIsServer(() => isServer)
            await act(async () => focusManager.setFocused(undefined))
        }
    })

    test('asks for the build folder before drawing anything', async () => {
        status = { directory: null, api: null, documentPath: null }
        await render()
        expect(frames).toEqual([])
        expect(document.body.textContent).toContain('Set APP_UI_DEV_DIR')
        expect(document.body.textContent).not.toContain('Set APP_UI_DEV_API')
    })

    test('answers operations through the dev server and checks what comes back', async () => {
        status = { ...available, api: 'http://127.0.0.1:8787/call' }
        const requests: { url: string; body: unknown }[] = []
        let answer: unknown = { ok: true, payload: { checks: 3 } }
        globalThis.fetch = Object.assign(
            async (input: string | URL | Request, init?: RequestInit) => {
                requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
                return Response.json(answer)
            },
            { preconnect: originalFetch.preconnect },
        )
        await render()
        const request = {
            requestId: 'request-1',
            operationId: 'checks-list',
            idempotencyKey: 'key-1',
            payload: { page: 1 },
        }
        const message = {
            ...request,
            type: 'apiRequest' as const,
            installId: 'dev-preview',
            installationGeneration: 1,
            generation: 1,
        }
        const signal = new AbortController().signal
        expect(await frame().onApiRequest(message, signal)).toEqual({
            ok: true,
            payload: { checks: 3 },
        })
        expect(requests).toEqual([
            {
                url: '/__app-ui/dev-preview/call',
                body: { ...request, permissionKeys: ['monitor-read'] },
            },
        ])
        answer = { ok: 'maybe' }
        expect(await frame().onApiRequest(message, signal)).toMatchObject({
            ok: false,
            problem: { requestId: 'request-1', code: 'unavailable', status: 503 },
        })
        expect(document.body.textContent).not.toContain('Set APP_UI_DEV_API')
    })

    test('opens confirmations in the platform and closes them with the frame', async () => {
        await render()
        const settle = mock(() => {})
        frame().onDialog({ dialogId: 'confirm' } as never, settle)
        expect(openDialog).toHaveBeenCalledWith({
            appName: 'App preview',
            dialogId: 'confirm',
            mount: 'dev-1-test-ticket',
            settle,
        })
        frame().onEnded?.()
        expect(cancelDialog).toHaveBeenCalledWith('dev-1-test-ticket')
    })

    test('shows why the frame ended and reloads it with a new session', async () => {
        await render()
        await act(async () => frame().onDisconnect('disconnected'))
        expect(container.querySelector('[data-frame]')).toBeNull()
        expect(document.body.textContent).toContain('The app frame ended (disconnected).')
        const reloads = [...container.querySelectorAll('button')].filter(
            (item) => item.textContent === 'Reload',
        )
        await click(reloads.at(-1))
        expect(container.querySelector('[data-frame]')).not.toBeNull()
        expect(frame().source.nonce).toBe('dev-2-test-ticket')
    })

    test('applies edited settings and opens a fresh frame for them', async () => {
        await render()
        const name = container.querySelector<HTMLInputElement>('input[name="name"]')
        const keys = container.querySelector<HTMLInputElement>('input[name="keys"]')
        if (!name || !keys) throw new Error('Settings fields are missing')
        await setInputValue(name, 'Monitoring')
        await setInputValue(keys, 'monitor-write,monitor-read,monitor-write')
        await click(button('Apply'))
        expect(changes.at(-1)).toEqual({
            ...search,
            name: 'Monitoring',
            keys: 'monitor-write,monitor-read,monitor-write',
        })
        await render()
        expect(frame().source.nonce).toBe('dev-2-test-ticket')
        expect(frame().app).toMatchObject({
            name: 'Monitoring',
            permissionKeys: ['monitor-read', 'monitor-write'],
        })
    })

    test('follows settings from browser history: a new frame and the draft, not for the route', async () => {
        await render()
        await render({ ...search, route: 'details' })
        expect(frame().source.nonce).toBe('dev-1-test-ticket')
        await render({ ...search, name: 'From history' })
        expect(frame().source.nonce).toBe('dev-2-test-ticket')
        expect(frame().app.name).toBe('From history')
        expect(container.querySelector<HTMLInputElement>('input[name="name"]')?.value).toBe(
            'From history',
        )
    })

    test('offers to read the status again when it could not be read', async () => {
        statusFails = true
        await render()
        expect(document.body.textContent).toContain('The preview status could not be read.')
        expect(frames).toEqual([])
        statusFails = false
        await click(button('Try again'))
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        expect(document.body.textContent).not.toContain('could not be read')
        expect(frame().source.nonce).toBe('dev-1-test-ticket')
    })

    test('draws a host row dialog in the platform dialog surface', async () => {
        const host = '0198d98a-0000-7000-8000-000000000001'
        await render({ ...search, surface: 'dialog', host })
        expect(frames).toEqual([])
        await click(button('Open dialog'))
        const current = frame()
        expect(current.slot).toBe('proxyHostTab')
        expect(current.app.slots).toEqual(['proxyHostTab'])
        expect(current.source.url).toBe(
            `${documentPath}#nonce=dev-2-test-ticket&slot=proxyHostTab&hostId=${host}`,
        )
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(host)
        await click(button('Close'))
        expect(document.querySelector('[data-frame]')).toBeNull()
    })
})

describe('app UI dev preview route', () => {
    test('exists only on the dev server and only for owners', async () => {
        const registry = new Map<string, { beforeLoad: (input: unknown) => void }>()
        await mock.module('@/features/Auth/middleware.ts', () => ({
            getAuthStateHandler: async () => null,
            logoutHandler: async () => ({ success: true }),
        }))
        await mock.module('@tanstack/react-router', () => ({
            createFileRoute:
                (path: string) => (options: { beforeLoad: (input: unknown) => void }) => {
                    registry.set(path, options)
                    return { options }
                },
            notFound: () => new Error('not-found'),
            lazyRouteComponent: () => () => null,
            redirect: (options: { to: string }) => new Error(`redirect:${options.to}`),
        }))
        const owner = { context: { user: { roles: ['owner'] } } }
        const viewer = { context: { user: { roles: ['viewer'] } } }
        const flag = 'RENTNERPROXY_APP_UI_DEV_PREVIEW'
        const previous = Reflect.get(globalThis, flag) as unknown
        try {
            Reflect.set(globalThis, flag, true)
            await import('@/routes/_authenticated/dev.app-ui.tsx')
            const route = registry.get('/_authenticated/dev/app-ui')
            if (!route) throw new Error('The preview route was not registered')
            expect(() => route.beforeLoad(owner)).not.toThrow()
            expect(() => route.beforeLoad(viewer)).toThrow('redirect:/')
            Reflect.set(globalThis, flag, false)
            expect(() => route.beforeLoad(owner)).toThrow('not-found')
        } finally {
            if (previous === undefined) Reflect.deleteProperty(globalThis, flag)
            else Reflect.set(globalThis, flag, previous)
        }
    })
})
