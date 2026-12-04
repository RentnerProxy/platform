import { afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered)
    GlobalRegistrator.register({
        url: 'https://platform.test/',
        settings: { device: { prefersReducedMotion: 'reduce' } },
    })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { createRemoteUiStore } = await import('@/lib/AppUi/remote-tree.ts')
const { default: RemoteAppView } =
    await import('@/features/AppUi/Components/RemoteAppView/index.tsx')

type Node = Record<string, unknown>
const element = (id: string, name: string, extra: Node = {}): Node => ({
    id,
    type: 1,
    element: name,
    children: [],
    ...extra,
})
const text = (id: string, data: string): Node => ({ id, type: 3, data })

const tree = element('1', 'ui-stack', {
    children: [
        element('2', 'ui-page-header', {
            properties: { eyebrow: 'Monitoring', heading: 'Overview', description: 'Checks' },
            children: [
                element('3', 'ui-button', {
                    properties: { label: 'Refresh', icon: 'activity' },
                    attributes: { slot: 'actions' },
                    eventListeners: { press: true },
                }),
            ],
        }),
        element('4', 'ui-card', {
            properties: { heading: 'Status', icon: 'heart-pulse' },
            children: [
                element('5', 'ui-description-list', {
                    children: [
                        element('6', 'ui-description-item', {
                            properties: { label: 'State' },
                            children: [
                                element('7', 'ui-badge', {
                                    properties: {
                                        tone: 'negative',
                                        label: 'Down',
                                        icon: 'auto',
                                        httpStatus: 503,
                                    },
                                }),
                            ],
                        }),
                        element('8', 'ui-description-item', {
                            properties: { label: 'Response time' },
                            children: [
                                element('9', 'ui-measure', {
                                    properties: { value: 1250, unit: 'ms' },
                                }),
                            ],
                        }),
                    ],
                }),
                element('10', 'ui-text', {
                    properties: { tone: 'muted' },
                    children: [text('11', 'Checked every minute')],
                }),
                element('12', 'ui-button', {
                    properties: {
                        label: 'Pause',
                        variant: 'danger',
                        confirm: {
                            heading: 'Pause checks?',
                            description: 'No checks run while paused.',
                            confirmLabel: 'Pause checks',
                            destructive: true,
                        },
                    },
                    eventListeners: { press: true },
                }),
                element('13', 'ui-button', { properties: { label: 'Silent' } }),
            ],
        }),
        element('14', 'ui-nav', {
            properties: {
                label: 'Sections',
                value: 'overview',
                items: [
                    { route: 'overview', label: 'Overview' },
                    { route: 'history', label: 'History' },
                ],
            },
            eventListeners: { navigate: true },
        }),
        element('15', 'ui-alert', {
            properties: { tone: 'warning', heading: 'Stale data' },
            children: [text('16', 'The last check is old.')],
        }),
        element('17', 'ui-data-table', {
            properties: { columns: [{ id: 'name', header: 'Name', kind: 'text' }], rows: [] },
        }),
    ],
})

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
    document.body.innerHTML = ''
})

async function mount() {
    const store = createRemoteUiStore()
    const onEvent = mock(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
        root.render(withTestLanguage(<RemoteAppView store={store} onEvent={onEvent} />))
    })
    cleanup = async () => act(async () => root.unmount())
    const apply = async (records: unknown[]) => {
        let accepted = false
        await act(async () => {
            accepted = store.apply(records)
        })
        return accepted
    }
    return { container, onEvent, apply }
}

function button(name: string) {
    return [...document.querySelectorAll('button')].find((candidate) =>
        candidate.textContent?.includes(name),
    )
}

test('draws the app tree with platform components and sends only the events it listens to', async () => {
    const { container, onEvent, apply } = await mount()
    expect(container.textContent).toContain('Loading app…')

    expect(await apply([[0, '~', tree, 0]])).toBe(true)
    expect(container.querySelector('h1')?.textContent).toBe('Overview')
    expect(container.textContent).toContain('Monitoring')
    expect(container.querySelector('h2')?.textContent).toBe('Status')
    expect(container.querySelector('dt')?.textContent).toBe('State')
    expect(container.querySelector('dd')?.textContent).toBe('Down503')
    expect(container.textContent).toContain('1,250 ms')
    expect(container.textContent).toContain('Checked every minute')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Stale data')
    expect(container.querySelector('nav')?.getAttribute('aria-label')).toBe('Sections')
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Overview')
    // A table without a heading or rows draws the platform table with its own empty state.
    expect(container.querySelector('section[aria-labelledby] h2')?.textContent).toBe('Entries')
    expect(container.textContent).toContain('Nothing here yet')

    await act(async () => button('Refresh')?.click())
    expect(onEvent).toHaveBeenLastCalledWith('3', 'press', {})
    await act(async () => button('History')?.click())
    expect(onEvent).toHaveBeenLastCalledWith('14', 'navigate', { route: 'history' })
    const sent = onEvent.mock.calls.length
    await act(async () => button('Silent')?.click())
    expect(onEvent).toHaveBeenCalledTimes(sent)

    // A confirmed press reaches the app only after the platform dialog.
    await act(async () => button('Pause')?.click())
    expect(onEvent).toHaveBeenCalledTimes(sent)
    expect(document.body.textContent).toContain('No checks run while paused.')
    await act(async () => button('Pause checks')?.click())
    expect(onEvent).toHaveBeenLastCalledWith('12', 'press', {})
})

test('updates drawn nodes in place and keeps the tree when a batch is rejected', async () => {
    const { container, apply } = await mount()
    await apply([[0, '~', tree, 0]])
    const header = container.querySelector('h1')

    expect(
        await apply([
            [3, '7', 'tone', 'positive'],
            [3, '7', 'label', 'Up'],
            [3, '7', 'httpStatus', null],
            [2, '11', 'Checked every 30 seconds'],
            [3, '3', 'pending', true],
            [3, '3', 'pendingLabel', 'Refreshing'],
        ]),
    ).toBe(true)
    expect(container.querySelector('dd')?.textContent).toBe('Up')
    expect(container.textContent).toContain('Checked every 30 seconds')
    expect(button('Refreshing')?.disabled).toBe(true)
    expect(container.querySelector('h1')).toBe(header)

    expect(
        await apply([
            [3, '7', 'label', 'Down'],
            [3, '7', 'tone', 'broken'],
        ]),
    ).toBe(false)
    expect(container.querySelector('dd')?.textContent).toBe('Up')

    expect(await apply([[1, '~', 0]])).toBe(true)
    expect(container.textContent).toBe('')
})

test('requires a new press when confirmation is removed and restored', async () => {
    const { apply, onEvent } = await mount()
    const confirm = {
        heading: 'Pause checks?',
        description: 'No checks run while paused.',
        confirmLabel: 'Confirm pause',
    }
    expect(
        await apply([
            [
                0,
                '~',
                element('1', 'ui-button', {
                    properties: { label: 'Pause', confirm },
                    eventListeners: { press: true },
                }),
                0,
            ],
        ]),
    ).toBe(true)
    await act(async () => button('Pause')?.click())
    expect(button('Confirm pause')).toBeDefined()

    expect(await apply([[3, '1', 'confirm', null]])).toBe(true)
    expect(button('Confirm pause')).toBeUndefined()
    expect(await apply([[3, '1', 'confirm', confirm]])).toBe(true)
    expect(button('Confirm pause')).toBeUndefined()
    expect(onEvent).not.toHaveBeenCalled()

    await act(async () => button('Pause')?.click())
    await act(async () => button('Confirm pause')?.click())
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenLastCalledWith('1', 'press', {})
})

test('draws a loading state as the content skeleton and keeps its words for screen readers', async () => {
    const { container, apply } = await mount()
    // Before the first batch the platform shows the same skeleton while the app starts.
    expect(container.querySelector('output[aria-busy="true"]')).not.toBeNull()

    const loading = element('1', 'ui-state', {
        properties: { kind: 'loading', heading: 'Waiting for the app…' },
    })
    expect(await apply([[0, '~', loading, 0]])).toBe(true)
    const status = container.querySelector('output[aria-busy="true"]')
    expect(status?.querySelector('.sr-only')?.textContent).toBe('Waiting for the app…')
    expect(status?.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0)
    // No dashed empty-state box with a lone line of text.
    expect(container.querySelector('h2')).toBeNull()

    const empty = element('2', 'ui-state', { properties: { kind: 'empty', heading: 'No hosts' } })
    expect(
        await apply([
            [1, '~', 0],
            [0, '~', empty, 0],
        ]),
    ).toBe(true)
    expect(container.querySelector('output[aria-busy="true"]')).toBeNull()
    expect(container.querySelector('h2')?.textContent).toBe('No hosts')
})

test('draws grids, times and action menus, and a chosen menu item reaches the app', async () => {
    const { container, onEvent, apply } = await mount()
    const layout = element('1', 'ui-grid', {
        properties: { columns: 2, gap: 'md' },
        children: [
            element('2', 'ui-time', {
                properties: { value: '2026-11-30T18:30:00.000Z', format: 'date' },
            }),
            element('3', 'ui-action-menu', {
                properties: {
                    label: 'Host actions',
                    items: [
                        { id: 'pause', label: 'Pause checks' },
                        { id: 'remove', label: 'Remove', destructive: true },
                    ],
                },
                eventListeners: { select: true },
            }),
        ],
    })
    expect(await apply([[0, '~', layout, 0]])).toBe(true)

    const grid = container.firstElementChild?.querySelector('.grid')
    expect(grid).not.toBeNull()
    const time = container.querySelector('time')
    expect(time?.getAttribute('datetime')).toBe('2026-11-30T18:30:00.000Z')
    expect(time?.textContent).toContain('2026')
    const trigger = container.querySelector('button[aria-label="Host actions"]')
    expect(trigger).not.toBeNull()

    await act(async () => {
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
            trigger!.dispatchEvent(
                new PointerEvent(type, { bubbles: true, cancelable: true, button: 0 }),
            )
    })
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((candidate) =>
        candidate.textContent?.includes('Pause checks'),
    )
    expect(item).toBeDefined()
    await act(async () => (item as HTMLElement).click())
    expect(onEvent).toHaveBeenCalledWith('3', 'select', { id: 'pause' })
})
