import { afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import withTestLanguage, { catalogs } from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'https://platform.test/' })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const { act, StrictMode } = await import('react')
const { createRoot } = await import('react-dom/client')
const { createRemoteUiStore, REMOTE_UI_ROOT } = await import('@/lib/AppUi/remote-tree.ts')
const { default: AppPage } = await import('@/features/AppUi/Components/AppPage.tsx')
const { default: RemoteAppView } =
    await import('@/features/AppUi/Components/RemoteAppView/index.tsx')

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
    document.body.replaceChildren()
})

const pageHeader = (id: string, heading: string) => ({
    id,
    type: 1,
    element: 'ui-page-header',
    properties: { heading },
    children: [],
})

async function mount() {
    const store = createRemoteUiStore()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanup = async () => act(async () => root.unmount())
    await act(async () => {
        root.render(
            withTestLanguage(
                <StrictMode>
                    <AppPage title="Monitoring">
                        <RemoteAppView store={store} onEvent={() => undefined} />
                    </AppPage>
                </StrictMode>,
                'de',
            ),
        )
    })
    return {
        container,
        headings: () => [...container.querySelectorAll('h1')].map((heading) => heading.textContent),
        apply: async (records: unknown[]) => {
            await act(async () => expect(store.apply(records)).toBe(true))
        },
    }
}

test('uses one named remote header and restores the fallback when none is available', async () => {
    const { apply, container, headings } = await mount()
    expect(headings()).toEqual(['Monitoring'])

    await apply([
        [0, REMOTE_UI_ROOT, pageHeader('1', '   '), 0],
        [0, REMOTE_UI_ROOT, pageHeader('2', 'Overview'), 1],
        [0, REMOTE_UI_ROOT, pageHeader('3', 'Details'), 2],
    ])
    expect(headings()).toEqual(['Overview'])
    expect(container.querySelector('h2')?.textContent).toBe('Details')

    await apply([[1, REMOTE_UI_ROOT, 1]])
    expect(headings()).toEqual(['Details'])

    await apply([[3, '3', 'heading', '   ']])
    expect(headings()).toEqual(['Monitoring'])
})

test('a remote dialog header does not replace the page heading', async () => {
    const { apply, headings } = await mount()
    await apply([
        [
            0,
            REMOTE_UI_ROOT,
            {
                id: '1',
                type: 1,
                element: 'ui-dialog',
                properties: { heading: 'Check settings' },
                children: [pageHeader('2', 'Interval')],
            },
            0,
        ],
    ])
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.querySelector('h1')).toBeNull()
    expect(
        [...document.querySelectorAll('[role="dialog"] h2')].map((heading) => heading.textContent),
    ).toContain('Interval')
    expect(headings()).toEqual(['Monitoring'])
})

test('a hidden tab header leaves the fallback in place and the invalid tab has a translated description', async () => {
    const { apply, container, headings } = await mount()
    await apply([
        [
            0,
            REMOTE_UI_ROOT,
            {
                id: '1',
                type: 1,
                element: 'ui-tabs',
                properties: { label: 'Sections', value: 'overview' },
                children: [
                    {
                        id: '2',
                        type: 1,
                        element: 'ui-tab-panel',
                        properties: { label: 'Overview', value: 'overview' },
                        children: [],
                    },
                    {
                        id: '3',
                        type: 1,
                        element: 'ui-tab-panel',
                        properties: { label: 'Settings', value: 'settings', invalid: true },
                        children: [pageHeader('4', 'Monitoring settings')],
                    },
                ],
            },
            0,
        ],
    ])
    const [overview, settings] = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    const description = settings?.getAttribute('aria-describedby')
    expect(description).toBeTruthy()
    expect(document.getElementById(description ?? '')?.textContent).toBe(
        catalogs.de.admin.proxyHosts.form.tabs.hasErrors,
    )
    expect(overview?.hasAttribute('aria-describedby')).toBe(false)
    expect(headings()).toEqual(['Monitoring'])

    await act(async () => settings?.click())
    expect(headings()).toEqual(['Monitoring settings'])

    await act(async () => overview?.click())
    expect(headings()).toEqual(['Monitoring'])
})
