// oxlint-disable no-await-in-loop -- Waits poll bounded UI transitions after serial React commits.
import { afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ReactElement } from 'react'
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
const columns = [
    { id: 'name', header: 'Name', kind: 'text', sortable: true, filter: { type: 'text' } },
    {
        id: 'status',
        header: 'Status',
        kind: 'badge',
        filter: {
            type: 'select',
            options: [
                { value: 'Up', label: 'Up' },
                { value: 'Down', label: 'Down' },
            ],
        },
    },
    { id: 'checked', header: 'Checked', kind: 'time', sortable: true },
    { id: 'duration', header: 'Duration', kind: 'measure' },
    { id: 'http', header: 'HTTP', kind: 'http-status' },
]
const rows = Array.from({ length: 12 }, (_, index) => ({
    id: `r${index + 1}`,
    cells: {
        name: `check-${String(index + 1).padStart(2, '0')}`,
        status: {
            badge: {
                tone: index === 0 ? 'negative' : 'positive',
                label: index === 0 ? 'Down' : 'Up',
            },
        },
        checked: { time: new Date(Date.UTC(2026, 10, 29, 12, index)).toISOString() },
        duration: { measure: { value: 1_250, unit: 'ms' } },
        http: { httpStatus: index === 0 ? 503 : 200 },
    },
}))
const onEvent = mock(() => {})

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
    onEvent.mockClear()
    document.body.innerHTML = ''
})

async function render(node: ReactElement) {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => root.render(withTestLanguage(node)))
    cleanup = async () => act(async () => root.unmount())
    return container
}

async function mount(tree: Node) {
    const store = createRemoteUiStore()
    const container = await render(<RemoteAppView store={store} onEvent={onEvent} />)
    let accepted = false
    await act(async () => {
        accepted = store.apply([[0, '~', tree, 0]])
    })
    expect(accepted).toBe(true)
    return { container, store }
}

function bodyRows(container: HTMLElement) {
    return [...container.querySelectorAll('tbody tr')]
}

async function click(target: Element | null | undefined) {
    if (!target) throw new Error('Nothing to click.')
    await act(async () => {
        target.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
        )
        await Promise.resolve()
    })
}

async function waitFor(check: () => boolean) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
        if (check()) return
        await act(async () => {
            await Bun.sleep(25)
        })
    }
    throw new Error('Condition never held.')
}

test('draws a client table with platform cells, search, pages and row actions', async () => {
    const { container } = await mount(
        element('1', 'ui-data-table', {
            properties: {
                heading: 'Checks',
                description: 'Recent checks of this host',
                columns,
                rows,
                pageSize: 5,
                searchable: true,
                searchLabel: 'Search checks',
                initialSort: { column: 'checked', desc: true },
                rowActions: [{ id: 'retry', label: 'Retry' }],
                itemLabel: 'checks',
            },
            eventListeners: { action: true },
        }),
    )

    expect(container.querySelector('section[aria-labelledby] h2')?.textContent).toBe('Checks')
    expect(bodyRows(container)).toHaveLength(5)
    // Newest first: the last row of the data leads the first page.
    expect(bodyRows(container)[0]?.textContent).toContain('check-12')
    expect(container.textContent).toContain('1,250 ms')
    expect(container.querySelector('th:last-child')?.textContent).toContain('Actions')

    await click(container.querySelector('button[aria-label="Go to next page"]'))
    await click(container.querySelector('button[aria-label="Go to last page"]'))
    const last = bodyRows(container)
    expect(last).toHaveLength(2)
    expect(last.at(-1)?.textContent).toContain('Down')
    expect(last.at(-1)?.textContent).toContain('503')

    await click(last.at(-1)?.querySelector('button[aria-label="Open actions"]'))
    await waitFor(() => document.querySelector('[role="menuitem"]') !== null)
    const retry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === 'Retry',
    )
    await act(async () => {
        for (const type of ['pointerdown', 'pointerup'])
            retry?.dispatchEvent(
                new PointerEvent(type, { bubbles: true, button: 0, pointerType: 'mouse' }),
            )
        retry?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await Promise.resolve()
    })
    expect(onEvent).toHaveBeenLastCalledWith('1', 'action', { action: 'retry', row: 'r1' })

    const search = container.querySelector<HTMLInputElement>('input[type="search"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
        setter?.call(search, 'check-03')
        search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitFor(() => bodyRows(container).length === 1)
    expect(bodyRows(container)[0]?.textContent).toContain('check-03')
})

test('asks a remote app for other rows instead of paging the ones it has', async () => {
    const { container, store } = await mount(
        element('1', 'ui-data-table', {
            properties: {
                columns,
                rows: rows.slice(0, 10),
                mode: 'remote',
                rowCount: 40,
                pageSize: 10,
            },
            eventListeners: { query: true },
        }),
    )
    expect(bodyRows(container)).toHaveLength(10)
    expect(container.querySelector('input[type="search"]')).toBeNull()

    await click(container.querySelector('button[aria-label="Go to next page"]'))
    expect(onEvent).toHaveBeenLastCalledWith('1', 'query', {
        search: '',
        filters: [],
        sort: null,
        page: { index: 1, size: 10 },
    })

    // The app answers with the second page; the platform shows it as it is.
    await act(async () => {
        store.apply([
            [
                3,
                '1',
                'rows',
                rows.slice(10).map((row) => ({ id: `${row.id}-page2`, cells: row.cells })),
            ],
        ])
    })
    expect(bodyRows(container)).toHaveLength(2)
    expect(container.textContent).toContain('11–20 of 40')
})

test('draws an app chart and status strip with the platform components', async () => {
    const { container } = await mount(
        element('1', 'ui-stack', {
            children: [
                element('2', 'ui-time-series-chart', {
                    properties: {
                        label: 'Response time',
                        unit: 'ms',
                        height: 'sm',
                        points: rows.slice(0, 4).map((row, index) => ({
                            id: row.id,
                            time: row.cells.checked.time,
                            value: index === 2 ? null : 100 + index * 50,
                            tone: index === 0 ? 'negative' : 'positive',
                            details: [{ label: 'HTTP', value: '200' }],
                        })),
                    },
                }),
                element('3', 'ui-status-strip', {
                    properties: {
                        label: 'Recent checks',
                        slots: 5,
                        emptyLabel: 'Not checked yet',
                        items: rows.slice(0, 3).map((row, index) => ({
                            id: row.id,
                            tone: index === 1 ? 'negative' : 'positive',
                            time: row.cells.checked.time,
                            label: index === 1 ? 'Down' : 'Up',
                        })),
                    },
                }),
            ],
        }),
    )

    expect(container.querySelector('figcaption')?.textContent).toBe('Response time')
    expect(container.querySelector('svg')?.getAttribute('aria-label')).toBe('Response time')

    const strip = container.querySelector('ol[aria-label="Recent checks"]')
    const slots = [...(strip?.querySelectorAll('li') ?? [])]
    expect(slots).toHaveLength(5)
    expect(slots.slice(0, 2).map((slot) => slot.textContent)).toEqual([
        'Not checked yet',
        'Not checked yet',
    ])
    const blocks = [...(strip?.querySelectorAll('button') ?? [])]
    expect(blocks.map((block) => block.getAttribute('aria-label')?.split(' · ')[1])).toEqual([
        'Up',
        'Down',
        'Up',
    ])
    expect(blocks[1]?.className).toContain('bg-danger-text')
})

test('shows and searches malformed times as text and sorts them after dates', async () => {
    const { container } = await mount(
        element('1', 'ui-data-table', {
            properties: {
                columns: [{ id: 'checked', header: 'Checked', kind: 'time', sortable: true }],
                rows: [
                    { id: 'october', cells: { checked: '2026-10-15T12:00:00.000Z' } },
                    { id: 'never', cells: { checked: 'Never' } },
                    { id: 'november', cells: { checked: '2026-11-29T12:00:00.000Z' } },
                ],
                initialSort: { column: 'checked', desc: true },
                searchable: true,
            },
        }),
    )
    expect(bodyRows(container)).toHaveLength(3)
    const displayedDates = () =>
        bodyRows(container).map((row) => row.querySelector('time')?.dateTime ?? row.textContent)
    expect(displayedDates()).toEqual([
        '2026-11-29T12:00:00.000Z',
        '2026-10-15T12:00:00.000Z',
        'Never',
    ])
    await click(container.querySelector('th button'))
    expect(displayedDates()).toEqual([
        '2026-10-15T12:00:00.000Z',
        '2026-11-29T12:00:00.000Z',
        'Never',
    ])
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
        setter?.call(search, 'Nov')
        search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitFor(() => bodyRows(container).length === 1)
    expect(bodyRows(container)[0]?.querySelector('time')?.getAttribute('dateTime')).toBe(
        '2026-11-29T12:00:00.000Z',
    )
    await act(async () => {
        setter?.call(search, 'never')
        search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitFor(() => bodyRows(container)[0]?.textContent === 'Never')
    expect(displayedDates()).toEqual(['Never'])
})

test('treats a cell with no own value as empty when rendering, sorting and searching', async () => {
    const { container } = await mount(
        element('1', 'ui-data-table', {
            properties: {
                columns: [
                    { id: 'constructor', header: 'Constructor', kind: 'text', sortable: true },
                ],
                rows: [
                    { id: 'empty', cells: {} },
                    { id: 'present', cells: { constructor: 'Builder' } },
                ],
                initialSort: { column: 'constructor', desc: false },
                searchable: true,
            },
        }),
    )
    expect(bodyRows(container).map((row) => row.textContent)).toEqual(['Builder', '—'])

    const search = container.querySelector<HTMLInputElement>('input[type="search"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
        setter?.call(search, 'Builder')
        search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitFor(() => bodyRows(container).length === 1)
    expect(bodyRows(container)[0]?.textContent).toBe('Builder')
})
