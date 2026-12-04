import { afterEach, expect, mock, test } from 'bun:test'
import type { ReactElement } from 'react'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { AppDraftHandoffContext, draftHandoff } from '@/features/AppUi/appDraftHandoffContext.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import type { RemoteUiStore } from '@/lib/AppUi/remote-tree.ts'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered)
    GlobalRegistrator.register({
        url: 'https://platform.test/',
        settings: { device: { prefersReducedMotion: 'reduce' } },
    })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const app: AppUiSummary = {
    appId: 'monitoring.app',
    installationId: 'monitoring-installation',
    generation: 3,
    uiBridgeVersion: '1.3.0',
    name: 'Monitoring',
    routes: ['host'],
    dialogs: [],
    slots: ['proxyHostTab'],
    events: [],
    permissionKeys: [],
    hostColumns: [],
    hostActions: [{ id: 'monitor', title: 'Monitoring', route: 'host' }],
    pages: [],
}
const onEvent = mock(() => {})
let frameStore: RemoteUiStore | undefined

await mock.module('@/features/AppUi/AppUiProvider.tsx', () => ({
    useAppUi: () => ({ sessionId: 'session', theme: 'light', apps: [app] }),
}))
// The frame draws the prepared tree, as it does once a remote app has connected.
await mock.module('@/features/AppUi/AppUiFrame.tsx', () => ({
    default: ({ fill }: { fill?: boolean }) =>
        frameStore ? <RemoteAppView store={frameStore} onEvent={onEvent} fill={fill} /> : null,
}))

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { createRemoteUiStore } = await import('@/lib/AppUi/remote-tree.ts')
const { default: RemoteAppView } =
    await import('@/features/AppUi/Components/RemoteAppView/index.tsx')
const { default: AppHostActionDialog } =
    await import('@/features/AppUi/Components/AppHostActionDialog.tsx')

type Node = Record<string, unknown>
const element = (id: string, name: string, extra: Node = {}): Node => ({
    id,
    type: 1,
    element: name,
    children: [],
    ...extra,
})
const text = (id: string, data: string): Node => ({ id, type: 3, data })
const savedValues = { interval: 60, domain: 'app.example.com', enabled: true, note: '' }

// The monitoring dialog: tabs in the navigation, a settings form and its actions in the footer.
const dialog = element('1', 'ui-dialog', {
    properties: { heading: 'Monitoring checks', size: 'xl', height: 'tall' },
    eventListeners: { close: true },
    children: [
        element('2', 'ui-tabs', {
            properties: { label: 'Sections', value: 'overview' },
            attributes: { slot: 'navigation' },
            eventListeners: { change: true },
            children: [
                element('3', 'ui-tab-panel', {
                    properties: { value: 'overview', label: 'Overview' },
                    children: [
                        element('4', 'ui-text', { children: [text('5', 'All checks pass')] }),
                    ],
                }),
                element('6', 'ui-tab-panel', {
                    properties: { value: 'settings', label: 'Settings' },
                    children: [
                        element('7', 'ui-form', {
                            properties: { id: 'policy', values: savedValues, version: 'v1' },
                            eventListeners: { submit: true, change: true },
                            children: [
                                element('8', 'ui-toggle', {
                                    properties: { name: 'enabled', label: 'Enabled' },
                                    eventListeners: { change: true },
                                }),
                                element('9', 'ui-select', {
                                    properties: {
                                        name: 'domain',
                                        label: 'Domain',
                                        options: [
                                            { value: 'app.example.com', label: 'app.example.com' },
                                            { value: 'www.example.com', label: 'www.example.com' },
                                        ],
                                    },
                                }),
                                element('10', 'ui-number-field', {
                                    properties: {
                                        name: 'interval',
                                        label: 'Interval',
                                        required: true,
                                        min: 30,
                                        max: 3600,
                                        step: 30,
                                        unit: 's',
                                    },
                                    eventListeners: { change: true },
                                }),
                                element('11', 'ui-text-field', {
                                    properties: {
                                        name: 'note',
                                        label: 'Note',
                                        help: 'Shown to operators',
                                        maxLength: 20,
                                    },
                                }),
                            ],
                        }),
                    ],
                }),
            ],
        }),
        element('12', 'ui-form-actions', {
            properties: {
                form: 'policy',
                saveLabel: 'Save',
                discardLabel: 'Discard',
                dirtyLabel: 'Unsaved changes',
                closeLabel: 'Close',
            },
            attributes: { slot: 'footer' },
            eventListeners: { close: true },
        }),
    ],
})

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
    frameStore = undefined
    onEvent.mockClear()
    document.body.innerHTML = ''
})

async function render(node: ReactElement) {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => root.render(withTestLanguage(node)))
    cleanup = async () => act(async () => root.unmount())
}

async function apply(store: RemoteUiStore, records: unknown[]) {
    let accepted = false
    await act(async () => {
        accepted = store.apply(records)
    })
    return accepted
}

function button(name: string) {
    return [...document.querySelectorAll('button')].find(
        (candidate) =>
            candidate.textContent?.trim() === name || candidate.getAttribute('aria-label') === name,
    )
}

function input(name: string) {
    const found = document.querySelector(`input[name="${name}"]`)
    if (!(found instanceof HTMLInputElement)) throw new Error(`No input named ${name}.`)
    return found
}

async function type(target: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
        setter?.call(target, value)
        target.dispatchEvent(new Event('input', { bubbles: true }))
        target.dispatchEvent(new Event('change', { bubbles: true }))
    })
}

async function click(target: HTMLElement | undefined) {
    if (!target) throw new Error('Nothing to click.')
    await act(async () => target.click())
}

async function escape(target: HTMLElement | undefined) {
    if (!target) throw new Error('No dialog to dismiss.')
    await act(async () =>
        target.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        ),
    )
}

test('closes a standalone dialog without a listener and lets the app reopen it', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    await apply(store, [
        [
            0,
            '~',
            element('1', 'ui-dialog', {
                properties: { heading: 'No close listener' },
            }),
            0,
        ],
    ])
    expect(button('Close dialog')?.disabled).toBe(false)
    await click(button('Close dialog'))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(onEvent).not.toHaveBeenCalled()

    await apply(store, [[3, '1', 'heading', 'New title']])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await apply(store, [[3, '1', 'open', false]])
    await apply(store, [[3, '1', 'open', true]])
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('New title')
})

test('offers a local close if an app ignores the close event', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    await apply(store, [
        [
            0,
            '~',
            element('1', 'ui-dialog', {
                properties: { heading: 'Unanswered close' },
                eventListeners: { close: true },
            }),
            0,
        ],
    ])
    await click(button('Close dialog'))
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Unanswered close')
    expect(button('Close anyway')).toBeUndefined()
    await act(async () => Bun.sleep(2_050))
    await click(button('Close anyway'))
    const dialogs = [...document.querySelectorAll('[role="dialog"]')]
    expect(dialogs).toHaveLength(2)
    const confirmButton = [...(dialogs.at(-1)?.querySelectorAll('button') ?? [])].find(
        (candidate) => candidate.textContent?.trim() === 'Close anyway',
    )
    await click(confirmButton)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(onEvent).toHaveBeenCalledTimes(1)
})

test('guards the fallback close and asks before leaving a pending app save', async () => {
    const store = createRemoteUiStore()
    frameStore = store
    const onOpenChange = mock(() => {})
    await render(
        <AppHostActionDialog
            open
            installationId={app.installationId}
            actionId="monitor"
            hostId="2f9c4b1e-6a3d-4e8f-9b7c-0d1e2f3a4b5c"
            hostDomains={['app.example.com']}
            onOpenChange={onOpenChange}
        />,
    )
    await apply(store, [
        [
            0,
            '~',
            element('1', 'ui-dialog', {
                properties: { heading: 'Saving settings' },
                eventListeners: { close: true },
                children: [
                    element('7', 'ui-form', {
                        properties: {
                            id: 'policy',
                            values: savedValues,
                            version: 'v1',
                            pending: true,
                        },
                    }),
                ],
            }),
            0,
        ],
    ])
    expect(button('Close')?.disabled).toBe(true)
    expect(button('Close dialog')?.disabled).toBe(true)
    await click(button('Close'))
    expect(onOpenChange).not.toHaveBeenCalled()

    await escape(button('Close dialog'))
    expect(document.body.textContent).toContain('A save already in progress may still finish.')
    await click(button('Cancel'))
    expect(onOpenChange).not.toHaveBeenCalled()

    await escape(button('Close dialog'))
    await click(button('Close anyway'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onEvent).not.toHaveBeenCalled()
})

test('draws an app dialog with platform tabs, a held draft and the footer guard', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    expect(await apply(store, [[0, '~', dialog, 0]])).toBe(true)

    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Monitoring checks')
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
    expect(tabs).toEqual(['Overview', 'Settings'])
    const panels = [...document.querySelectorAll('[role="tabpanel"]')]
    expect(panels.map((panel) => panel.hasAttribute('hidden'))).toEqual([false, true])
    expect(button('Save')?.disabled).toBe(true)
    expect(button('Discard')).toBeUndefined()
    expect(button('Close')?.disabled).toBe(false)

    await click(button('Settings'))
    expect(onEvent).toHaveBeenLastCalledWith('2', 'change', { value: 'settings' })
    expect(panels.map((panel) => panel.hasAttribute('hidden'))).toEqual([true, false])

    await type(input('interval'), '120')
    expect(onEvent).toHaveBeenCalledWith('10', 'change', { value: 120 })
    expect(onEvent).toHaveBeenCalledWith('7', 'change', {
        values: { ...savedValues, interval: 120 },
        dirty: true,
        valid: true,
    })
    expect(document.body.textContent).toContain('Unsaved changes')
    expect(button('Discard')?.disabled).toBe(false)
    expect(button('Close')?.disabled).toBe(true)
    expect(button('Close dialog')?.disabled).toBe(true)
    expect(button('Save')?.disabled).toBe(false)

    // Off the 30-second step: the platform keeps the draft but will not save it.
    await type(input('interval'), '45')
    expect(button('Save')?.disabled).toBe(true)
    await type(input('interval'), '90')
    await click(button('Save'))
    expect(onEvent).toHaveBeenLastCalledWith('7', 'submit', {
        values: { ...savedValues, interval: 90 },
        version: 'v1',
    })
    expect(button('Save')?.disabled).toBe(true)

    // The app saves and sends the new version, which leaves a clean form.
    expect(
        await apply(store, [
            [3, '7', 'values', { ...savedValues, interval: 90 }],
            [3, '7', 'version', 'v2'],
        ]),
    ).toBe(true)
    expect(document.body.textContent).not.toContain('Unsaved changes')
    expect(input('interval').value).toBe('90')
    expect(button('Close')?.disabled).toBe(false)

    await click(button('Close'))
    expect(onEvent).toHaveBeenCalledWith('12', 'close', {})
    expect(onEvent).toHaveBeenLastCalledWith('1', 'close', {})
})

test('discards a draft and binds toggles and text fields to it', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    await apply(store, [[0, '~', dialog, 0]])
    await click(button('Settings'))

    expect(input('note').maxLength).toBe(20)
    await click(document.querySelector<HTMLElement>('input[name="enabled"]') ?? undefined)
    expect(onEvent).toHaveBeenCalledWith('8', 'change', { value: false })
    await type(input('note'), 'Checked hourly')
    expect(button('Save')?.disabled).toBe(false)
    expect(document.querySelector('button[aria-label="Shown to operators"]')).not.toBeNull()

    await click(button('Discard'))
    expect(input('note').value).toBe('')
    expect(input('enabled').checked).toBe(true)
    expect(button('Discard')).toBeUndefined()
})

test('caps text field input when the app omits a length limit', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    await apply(store, [[0, '~', dialog, 0]])
    await click(button('Settings'))

    expect(await apply(store, [[3, '11', 'maxLength', null]])).toBe(true)
    expect(input('note').maxLength).toBe(10_000)
})

test('clears incomplete numeric text only when the form resets', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    await apply(store, [[0, '~', dialog, 0]])
    await click(button('Settings'))

    await type(input('interval'), '6e')
    expect(input('interval').value).toBe('6e')
    expect(input('interval').getAttribute('aria-invalid')).toBe('true')

    expect(await apply(store, [[3, '7', 'values', { ...savedValues, note: 'Updated' }]])).toBe(true)
    expect(input('interval').value).toBe('6e')
    expect(await apply(store, [[3, '7', 'version', 'v2']])).toBe(true)
    expect(input('interval').value).toBe(String(savedValues.interval))
    expect(input('interval').hasAttribute('aria-invalid')).toBe(false)

    await type(input('interval'), '6e')
    expect(button('Save')?.disabled).toBe(true)
    expect(button('Discard')?.disabled).toBe(false)
    expect(button('Close')?.disabled).toBe(true)
    await click(button('Discard'))
    expect(input('interval').value).toBe(String(savedValues.interval))
    expect(input('interval').hasAttribute('aria-invalid')).toBe(false)
    expect(button('Discard')).toBeUndefined()
    expect(button('Close')?.disabled).toBe(false)
    expect(onEvent).toHaveBeenLastCalledWith('7', 'change', {
        values: { ...savedValues, note: 'Updated' },
        dirty: false,
        valid: true,
    })
})

test('resets native bad input with an empty value and keeps the number field focused', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    await apply(store, [[0, '~', dialog, 0]])
    await click(button('Settings'))
    await apply(store, [
        [3, '7', 'values', { ...savedValues, interval: null }],
        [3, '10', 'required', false],
        [3, '10', 'value', 10],
    ])

    const interval = input('interval')
    await act(async () => interval.focus())
    expect(interval.value).toBe('')
    // Happy DOM does not model a browser's incomplete numeric editing buffer.
    let badInput = true
    Object.defineProperty(interval.validity, 'badInput', { get: () => badInput })
    const property = Object.getOwnPropertyDescriptor(interval, 'value')
    Object.defineProperty(interval, 'value', {
        ...property,
        set(value: string) {
            badInput = false
            property?.set?.call(interval, value)
        },
    })
    onEvent.mockClear()
    await act(async () => interval.dispatchEvent(new Event('input', { bubbles: true })))
    expect(interval.getAttribute('aria-invalid')).toBe('true')
    expect(button('Discard')?.disabled).toBe(false)
    expect(onEvent).not.toHaveBeenCalled()

    expect(await apply(store, [[3, '7', 'version', 'v2']])).toBe(true)
    expect(interval.value).toBe('')
    expect(interval.validity.badInput).toBe(false)
    expect(interval.hasAttribute('aria-invalid')).toBe(false)
    expect(document.activeElement).toBe(interval)

    await type(interval, '90')
    await type(interval, '')
    expect(interval.value).toBe('')
    expect(onEvent).toHaveBeenLastCalledWith('10', 'change', { value: null })
    expect(button('Discard')).toBeUndefined()
})

test('preserves empty number values both inside and outside a form', async () => {
    const store = createRemoteUiStore()
    await render(<RemoteAppView store={store} onEvent={onEvent} />)
    expect(await apply(store, [[0, '~', dialog, 0]])).toBe(true)
    await click(button('Settings'))
    expect(
        await apply(store, [
            [3, '10', 'required', false],
            [3, '10', 'value', 10],
            [
                0,
                '~',
                element('20', 'ui-number-field', {
                    properties: { name: 'standalone', label: 'Standalone', value: null },
                    eventListeners: { change: true },
                }),
                1,
            ],
        ]),
    ).toBe(true)

    expect(input('interval').value).toBe('60')
    await type(input('interval'), '')
    expect(input('interval').value).toBe('')
    await click(button('Save'))
    expect(onEvent).toHaveBeenLastCalledWith('7', 'submit', {
        values: { ...savedValues, interval: null },
        version: 'v1',
    })

    const standalone = input('standalone')
    expect(standalone.value).toBe('')
    expect(await apply(store, [[3, '20', 'value', 20]])).toBe(true)
    expect(standalone.value).toBe('20')
    await type(standalone, '')
    expect(standalone.value).toBe('')
    expect(onEvent).toHaveBeenLastCalledWith('20', 'change', { value: null })
    await type(standalone, '30')
    expect(await apply(store, [[3, '20', 'value', null]])).toBe(true)
    expect(standalone.value).toBe('')
})

test('fills the host action dialog with the app dialog instead of opening a second one', async () => {
    const store = createRemoteUiStore()
    frameStore = store
    const onOpenChange = mock(() => {})
    await render(
        <AppHostActionDialog
            open
            installationId={app.installationId}
            actionId="monitor"
            hostId="2f9c4b1e-6a3d-4e8f-9b7c-0d1e2f3a4b5c"
            hostDomains={['app.example.com']}
            onOpenChange={onOpenChange}
        />,
    )
    // Until the app draws a dialog, the platform dialog shows the action and its own close button.
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Monitoring')
    expect(button('Save')).toBeUndefined()

    await apply(store, [[0, '~', dialog, 0]])
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Monitoring checks')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('app.example.com')
    expect(document.querySelector('[role="dialog"] footer')?.textContent).toContain('Save')
    expect(document.querySelectorAll('[role="tablist"]')).toHaveLength(1)

    await click(button('Settings'))
    await type(input('interval'), '120')
    expect(button('Close dialog')?.disabled).toBe(true)
    await click(button('Discard'))
    expect(button('Close dialog')?.disabled).toBe(false)

    await click(button('Close'))
    expect(onEvent).toHaveBeenCalledWith('1', 'close', {})
    expect(onOpenChange).toHaveBeenLastCalledWith(false)

    // The app may also close the platform dialog itself.
    onOpenChange.mockClear()
    await apply(store, [[3, '1', 'open', false]])
    expect(onOpenChange).toHaveBeenCalledWith(false)
})

test('an app update keeps the unsaved draft and asks the user to check it', async () => {
    const kept = { current: null }
    const handoff = draftHandoff('monitoring', kept)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanup = async () => act(async () => root.unmount())
    const show = async (generation: number, store: RemoteUiStore) =>
        act(async () =>
            root.render(
                withTestLanguage(
                    <AppDraftHandoffContext value={handoff}>
                        <RemoteAppView key={generation} store={store} onEvent={onEvent} />
                    </AppDraftHandoffContext>,
                ),
            ),
        )

    const before = createRemoteUiStore()
    await show(1, before)
    await apply(before, [[0, '~', dialog, 0]])
    await click(button('Settings'))
    await type(input('interval'), '120')
    expect(document.body.textContent).not.toContain('The app was updated')

    // The new generation draws the same form; the user's interval comes back, still unsaved.
    const after = createRemoteUiStore()
    await show(2, after)
    expect(kept.current).toBeNull()
    await apply(after, [[0, '~', dialog, 0]])
    await click(button('Settings'))
    expect(input('interval').value).toBe('120')
    expect(document.body.textContent).toContain('The app was updated')
    expect(document.body.textContent).toContain('Your unsaved changes were kept')
    expect(document.body.textContent).toContain('Unsaved changes')
    expect(button('Save')?.disabled).toBe(false)

    await click(button('Dismiss notice'))
    expect(document.body.textContent).not.toContain('The app was updated')
})

test('restores a carried draft into a form drawn before the view mounts', async () => {
    const store = createRemoteUiStore()
    const handoff = draftHandoff('monitoring', { current: null })
    handoff.keep(new Map([['policy', { interval: { value: 120, kind: 'number' } }]]))

    expect(
        await apply(store, [
            [
                0,
                '~',
                element('1', 'ui-form', {
                    properties: { id: 'policy', values: { interval: 60 }, version: 'v2' },
                    eventListeners: { change: true },
                    children: [
                        element('2', 'ui-number-field', {
                            properties: { name: 'interval', label: 'Interval' },
                        }),
                    ],
                }),
                0,
            ],
        ]),
    ).toBe(true)
    await render(
        <AppDraftHandoffContext value={handoff}>
            <RemoteAppView store={store} onEvent={onEvent} />
        </AppDraftHandoffContext>,
    )

    expect(input('interval').value).toBe('120')
    expect(document.body.textContent).toContain('Your unsaved changes were kept')
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledWith('1', 'change', {
        values: { interval: 120 },
        dirty: true,
        valid: true,
    })
})
