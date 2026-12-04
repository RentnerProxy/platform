import { afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { Root } from 'react-dom/client'

import { TOOLTIP_PROVIDER_PROPS } from '@/config/tooltip.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { AppFramePool } from '@/features/AppUi/appFramePool.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import { withLanguageRoot } from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register()
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const navigationApp: AppUiSummary = {
    appId: 'test.app',
    installationId: 'test-installation',
    generation: 1,
    uiBridgeVersion: '1.0.0',
    name: 'Navigation app',
    slots: ['navigation'],
    routes: ['overview', 'details'],
    dialogs: [],
    events: [],
    permissionKeys: [],
    hostColumns: [],
    hostActions: [],
    pages: [
        {
            id: 'navigation',
            route: 'overview',
            title: 'Navigation app',
            group: 'apps',
            icon: 'puzzle',
        },
    ],
}
const slotApps: AppUiSummary[] = [
    navigationApp,
    {
        ...navigationApp,
        appId: 'test.widget',
        installationId: 'test-widget',
        name: 'Dashboard widget',
        slots: ['dashboardWidget'],
        pages: [],
    },
]
// An app with extensions places each declared page in its own group, with its own icon.
const extensionApp: AppUiSummary = {
    ...navigationApp,
    appId: 'test.extensions',
    installationId: 'test-extensions',
    name: 'Watcher',
    routes: ['overview', 'checks', 'details'],
    extensionCatalog: '1.0.0',
    pages: [
        {
            id: 'checks',
            route: 'checks',
            title: { en: 'Health checks', de: 'Prüfungen' },
            group: 'operations',
            icon: 'activity',
        },
        { id: 'watch', route: 'overview', title: 'Watcher', group: 'security', icon: 'shield' },
    ],
}
let inventory: AppUiSummary[] = slotApps
const listInventory = mock(async () => inventory)
await mock.module('@/features/AppUi/middleware.ts', () => ({
    listAppUisHandler: listInventory,
    renewAppUiAssetsHandler: async () => true,
    // The provider's frame pool opens frames only when a view asks; the shell opens none.
    openAppUiHandler: async () => ({
        ok: false as const,
        problem: { status: 404, code: 'notFound', title: 'No frames in this test' },
    }),
}))

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { default: AppUiProvider, useAppUi } = await import('@/features/AppUi/AppUiProvider.tsx')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } =
    await import('@tanstack/react-router')
const { default: ApplicationTopbar } =
    await import('@/layouts/AuthenticatedLayout/Components/ApplicationShell/Components/ApplicationTopbar.tsx')
const { default: ApplicationVersion } =
    await import('@/layouts/AuthenticatedLayout/Components/ApplicationShell/Components/ApplicationVersion.tsx')
const { default: ApplicationNavigation } =
    await import('@/layouts/AuthenticatedLayout/Components/ApplicationShell/Components/ApplicationNavigation/index.tsx')
const { default: ApplicationSidebarScrollIndicator } =
    await import('@/layouts/AuthenticatedLayout/Components/ApplicationShell/Components/ApplicationSidebarScrollIndicator/index.tsx')
const { default: useApplicationNavigationLogic } =
    await import('@/layouts/AuthenticatedLayout/Components/ApplicationShell/Hooks/useNavigationExpansion.ts')
const { TooltipProvider } = await import('@rentnerkev/tooltips/tooltip')

function navigationRouter(path: string) {
    const rootRoute = createRootRoute()
    const routes = [
        '/',
        '/proxy-hosts',
        '/access-policies',
        '/users',
        '/app-catalog',
        '/apps/$installationId/{-$routeId}',
        '/audit-logs',
        '/proxy-access-logs',
        '/migration',
    ].map((routePath) => createRoute({ getParentRoute: () => rootRoute, path: routePath }))

    return createRouter({
        routeTree: rootRoute.addChildren(routes),
        history: createMemoryHistory({ initialEntries: [path] }),
    })
}

let activeRoot: Root | null = null

async function render(element: ReactElement): Promise<HTMLElement> {
    const container = document.createElement('div')
    document.body.append(container)
    activeRoot = withLanguageRoot(createRoot(container))

    await act(async () => {
        activeRoot?.render(<TooltipProvider {...TOOLTIP_PROVIDER_PROPS}>{element}</TooltipProvider>)
    })

    return container
}

async function click(element: Element): Promise<void> {
    await act(async () => {
        element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await Promise.resolve()
    })
}

function ApplicationTopbarHarness() {
    const navigation = useApplicationNavigationLogic()

    return (
        <ApplicationTopbar
            isMobileNavigationOpen={navigation.state.isMobileNavigationOpen}
            isNavigationExpanded={navigation.state.isNavigationExpanded}
            mobileNavigationToggleLabel={navigation.state.mobileNavigationToggleLabel}
            navigationToggleLabel={navigation.state.navigationToggleLabel}
            onToggleMobileNavigation={navigation.handler.toggleMobileNavigation}
            onToggleNavigation={navigation.handler.toggleNavigation}
            themeControl={<button type="button">Theme</button>}
        />
    )
}

function SidebarScrollHarness() {
    const sidebarRef = useRef<HTMLElement>(null)
    const scrollContainerRef = useRef<HTMLDivElement>(null)

    return (
        <aside ref={sidebarRef}>
            <div id="application-navigation-links" ref={scrollContainerRef}>
                <div>Navigation</div>
            </div>
            <ApplicationSidebarScrollIndicator
                scrollContainerRef={scrollContainerRef}
                sidebarRef={sidebarRef}
            />
        </aside>
    )
}

afterEach(async () => {
    await act(async () => {
        activeRoot?.unmount()
    })
    activeRoot = null
    document.body.replaceChildren()
})

describe('application topbar', () => {
    test('failed update checks show a static focusable details button and tooltip', async () => {
        let opens = 0
        const container = await render(
            <ApplicationVersion
                data={{
                    status: 'unavailable',
                    checkedAt: null,
                    currentChannel: null,
                    latest: null,
                }}
                onOpen={() => {
                    opens += 1
                }}
            />,
        )
        const button = container.querySelector<HTMLButtonElement>('button')!
        expect(button.getAttribute('aria-label')).toBe('Update check failed — open details')
        expect(button.getAttribute('aria-haspopup')).toBe('dialog')
        expect(button.classList.contains('size-11')).toBeTrue()
        expect(button.querySelector('.application-update-signal')).toBeNull()
        await act(async () => {
            button.focus()
            await Promise.resolve()
        })
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
            'Update check failed',
        )
        await click(button)
        expect(opens).toBe(1)
    })

    test('update indicator has a focus tooltip and an accessible dialog button', async () => {
        let opens = 0
        const container = await render(
            <ApplicationVersion
                data={{
                    status: 'available',
                    checkedAt: null,
                    currentChannel: 'beta',
                    latest: {
                        version: '1.0.0-beta.2',
                        tag: 'v1.0.0-beta.2',
                        channel: 'beta',
                        url: 'https://github.com/RentnerProxy/platform/releases',
                        notes: null,
                        image: {
                            status: 'pending',
                            reference: null,
                            digest: null,
                            platform: 'linux/amd64',
                        },
                        compatibility: {
                            status: 'unsupported',
                            minimumVersion: null,
                            intermediateVersion: null,
                        },
                        appRequirements: { status: 'pending', environment: null, features: [] },
                    },
                }}
                onOpen={() => {
                    opens += 1
                }}
            />,
        )
        const button = container.querySelector<HTMLButtonElement>('button')!
        expect(button.getAttribute('aria-haspopup')).toBe('dialog')
        expect(button.classList.contains('size-11')).toBeTrue()
        expect(button.classList.contains('text-amber-400')).toBeTrue()
        await act(async () => {
            button.focus()
            await Promise.resolve()
        })
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('1.0.0-beta.2')
        await click(button)
        expect(opens).toBe(1)
    })

    test('replaces session metadata with an accessible navigation toggle', async () => {
        const container = await render(<ApplicationTopbarHarness />)
        const collapseButton = container.querySelector<HTMLButtonElement>(
            'button[aria-controls="application-navigation"]',
        )

        expect(container.textContent).not.toContain('Authenticated session')
        expect(collapseButton).not.toBeNull()
        expect(collapseButton?.hasAttribute('title')).toBe(false)
        expect(collapseButton?.getAttribute('aria-expanded')).toBe('true')

        await act(async () => {
            collapseButton?.focus()
            await Promise.resolve()
        })

        const tooltip = document.querySelector('[role="tooltip"]')
        expect(tooltip?.textContent).toContain('Collapse navigation')
        const tooltipSurface = document.querySelector('.rentnerproxy-tooltip')
        expect(tooltipSurface?.classList.contains('border-border')).toBe(true)
        expect(tooltipSurface?.classList.contains('bg-surface-raised')).toBe(true)
        expect(tooltipSurface?.classList.contains('text-ink')).toBe(true)
        expect(TOOLTIP_PROVIDER_PROPS).toMatchObject({ delayDuration: 80, skipDelayDuration: 50 })

        await click(collapseButton!)

        const expandButton = container.querySelector<HTMLButtonElement>(
            'button[aria-controls="application-navigation"]',
        )
        expect(expandButton).not.toBeNull()
        expect(expandButton?.getAttribute('aria-expanded')).toBe('false')
    })

    test('opens the mobile page menu without changing the desktop sidebar', async () => {
        const container = await render(<ApplicationTopbarHarness />)
        const mobileButton = container.querySelector<HTMLButtonElement>(
            'button[aria-controls="application-mobile-navigation"]',
        )
        const desktopButton = container.querySelector<HTMLButtonElement>(
            'button[aria-controls="application-navigation"]',
        )

        expect(mobileButton?.getAttribute('aria-expanded')).toBe('false')
        expect(desktopButton?.getAttribute('aria-expanded')).toBe('true')

        await click(mobileButton!)

        expect(mobileButton?.getAttribute('aria-expanded')).toBe('true')
        expect(desktopButton?.getAttribute('aria-expanded')).toBe('true')
    })
})

describe('application navigation groups', () => {
    test('replaces its frame pool when platform permissions change in the same session', async () => {
        const client = new QueryClient()
        const observePool = mock((_pool: AppFramePool) => {})
        const user = {
            id: 'test-user',
            displayName: 'Viewer',
            email: 'viewer@example.test',
            profileImageVersion: null,
            roles: [],
            permissions: [PERMISSIONS.APP_ACCESS],
            language: 'en',
            themeMode: 'light',
        } as const

        function ObservePool() {
            const pool = useAppUi()?.framePool
            useLayoutEffect(() => {
                if (pool) observePool(pool)
            }, [pool])
            return null
        }

        function Harness() {
            const [discovery, setDiscovery] = useState(true)
            const permissions = discovery
                ? [...user.permissions, PERMISSIONS.DOCKER_DISCOVERY_VIEW]
                : user.permissions
            return (
                <AppUiProvider
                    user={{ ...user, permissions }}
                    sessionId="test-session"
                    theme="light"
                    active
                >
                    <ObservePool />
                    <button type="button" onClick={() => setDiscovery(false)}>
                        Change permissions
                    </button>
                </AppUiProvider>
            )
        }

        try {
            const container = await render(
                <QueryClientProvider client={client}>
                    <Harness />
                </QueryClientProvider>,
            )
            const initial = observePool.mock.lastCall?.[0]
            expect(initial).toBeDefined()
            await click(container.querySelector('button')!)
            expect(observePool).toHaveBeenCalledTimes(2)
            expect(observePool.mock.lastCall?.[0]).not.toBe(initial)
        } finally {
            await act(async () => activeRoot?.unmount())
            activeRoot = null
            client.clear()
        }
    })

    test('groups the catalog and authorized navigation apps before Logs & data', async () => {
        const router = navigationRouter('/apps/test-installation/details')
        const client = new QueryClient()
        const user = {
            id: 'test-user',
            displayName: 'Viewer',
            email: 'viewer@example.test',
            profileImageVersion: null,
            roles: [],
            permissions: [PERMISSIONS.APP_ACCESS],
            language: 'en',
            themeMode: 'light',
        } as const
        await router.load()

        try {
            const container = await render(
                <QueryClientProvider client={client}>
                    <RouterContextProvider router={router}>
                        <AppUiProvider user={user} sessionId="test-session" theme="light" active>
                            <ApplicationNavigation
                                items={[
                                    { to: '/app-catalog', label: 'App catalog' },
                                    { to: '/audit-logs', label: 'Audit log' },
                                ]}
                            />
                        </AppUiProvider>
                    </RouterContextProvider>
                </QueryClientProvider>,
            )
            await act(async () => {
                await Bun.sleep(10)
            })

            const buttons = [
                ...container.querySelectorAll<HTMLButtonElement>('nav section > button'),
            ]
            expect(buttons.map((button) => button.textContent)).toEqual(['Apps2', 'Logs & data1'])
            const panel = document.getElementById(buttons[0]!.getAttribute('aria-controls')!)
            expect(panel?.hidden).toBeFalse()
            const links = [...(panel?.querySelectorAll('a') ?? [])]
            expect(links.map((link) => link.textContent)).toEqual(['App catalog', 'Navigation app'])
            expect(links[1]?.getAttribute('data-status')).toBe('active')
            await click(buttons[0]!)
            expect(panel?.hidden).toBeTrue()

            const inventoryQuery = { queryKey: ['app-ui'] }
            const reloadInventory = () =>
                act(async () => {
                    await client.refetchQueries(inventoryQuery)
                    await Bun.sleep(10)
                })
            listInventory.mockRejectedValueOnce(new Error('inventory temporarily unavailable'))
            await reloadInventory()
            expect(client.getQueryCache().findAll(inventoryQuery)[0]?.state.status).toBe('error')
            expect(container.textContent).toContain('Navigation app')

            inventory = []
            await reloadInventory()
            expect(container.textContent).not.toContain('Navigation app')
        } finally {
            await act(async () => activeRoot?.unmount())
            activeRoot = null
            client.clear()
            inventory = slotApps
        }
    })

    test('places declared app pages in their groups and highlights the open page', async () => {
        inventory = [extensionApp]
        const router = navigationRouter('/apps/test-extensions/details')
        const client = new QueryClient()
        const user = {
            id: 'test-user',
            displayName: 'Viewer',
            email: 'viewer@example.test',
            profileImageVersion: null,
            roles: [],
            permissions: [PERMISSIONS.APP_ACCESS],
            language: 'en',
            themeMode: 'light',
        } as const
        await router.load()

        try {
            const container = await render(
                <QueryClientProvider client={client}>
                    <RouterContextProvider router={router}>
                        <AppUiProvider user={user} sessionId="test-session" theme="light" active>
                            <ApplicationNavigation
                                items={[
                                    { to: '/proxy-hosts', label: 'Proxy hosts' },
                                    { to: '/app-catalog', label: 'App catalog' },
                                ]}
                            />
                        </AppUiProvider>
                    </RouterContextProvider>
                </QueryClientProvider>,
            )
            await act(async () => {
                await Bun.sleep(10)
            })

            const sections = [...container.querySelectorAll('nav section')]
            expect(
                sections.map((section) => [
                    section.querySelector('button')?.textContent,
                    [...section.querySelectorAll('a')].map((link) => link.textContent),
                ]),
            ).toEqual([
                ['Operations2', ['Proxy hosts', 'Health checks']],
                ['Security1', ['Watcher']],
                ['Apps1', ['App catalog']],
            ])
            const [checks, watch] = ['Health checks', 'Watcher'].map((label) =>
                [...container.querySelectorAll('a')].find((link) => link.textContent === label)!,
            )
            expect(checks?.getAttribute('href')).toBe('/apps/test-extensions')
            expect(watch?.getAttribute('href')).toBe('/apps/test-extensions/overview')
            expect(checks?.querySelector('svg')?.getAttribute('class')).toContain('lucide-activity')
            // A declared route without its own page keeps the app's first page highlighted.
            expect(checks?.className).toContain('bg-brand-500/12')
            expect(watch?.className).not.toContain('bg-brand-500/12')
            const operations = sections[0]!.querySelector('button')!
            expect(operations.getAttribute('aria-expanded')).toBe('true')

            await act(async () => {
                await router.navigate({
                    to: '/apps/$installationId/{-$routeId}',
                    params: { installationId: extensionApp.installationId, routeId: undefined },
                })
            })
            expect(checks?.className).toContain('bg-brand-500/12')
            expect(watch?.className).not.toContain('bg-brand-500/12')
        } finally {
            await act(async () => activeRoot?.unmount())
            activeRoot = null
            client.clear()
            inventory = slotApps
        }
    })

    test('shows the current section, keeps the final log order, and expands the next active section', async () => {
        const router = navigationRouter('/audit-logs')
        const container = await render(
            <RouterContextProvider router={router}>
                <ApplicationNavigation
                    items={[
                        { to: '/', label: 'Overview', exact: true },
                        { to: '/proxy-hosts', label: 'Proxy hosts' },
                        { to: '/access-policies', label: 'Access policies' },
                        { to: '/users', label: 'Users' },
                        { to: '/audit-logs', label: 'Audit log' },
                        { to: '/proxy-access-logs', label: 'Access logs' },
                        { to: '/migration', label: 'Import / Export' },
                    ]}
                />
            </RouterContextProvider>,
        )
        const buttons = [...container.querySelectorAll<HTMLButtonElement>('nav section > button')]
        expect(buttons).toHaveLength(4)
        expect(buttons.map((button) => button.textContent)).toEqual([
            'Operations2',
            'Security1',
            'Users & roles1',
            'Logs & data3',
        ])

        const operationsPanel = document.getElementById(buttons[0]!.getAttribute('aria-controls')!)!
        const recordsPanel = document.getElementById(buttons[3]!.getAttribute('aria-controls')!)!
        expect(buttons[0]!.getAttribute('aria-expanded')).toBe('false')
        expect(operationsPanel.hidden).toBe(true)
        expect(buttons[3]!.getAttribute('aria-expanded')).toBe('true')
        expect([...recordsPanel.querySelectorAll('a')].map((link) => link.textContent)).toEqual([
            'Audit log',
            'Access logs',
            'Import / Export',
        ])

        await click(buttons[3]!)
        expect(recordsPanel.hidden).toBe(true)
        await click(buttons[3]!)
        expect(recordsPanel.hidden).toBe(false)

        await act(async () => {
            await router.navigate({ to: '/proxy-hosts' })
        })
        expect(buttons[0]!.getAttribute('aria-expanded')).toBe('true')
        expect(operationsPanel.hidden).toBe(false)
    })

    test('omits sections without visible destinations', async () => {
        const router = navigationRouter('/')
        const container = await render(
            <RouterContextProvider router={router}>
                <ApplicationNavigation items={[{ to: '/', label: 'Overview', exact: true }]} />
            </RouterContextProvider>,
        )

        expect(container.querySelectorAll('nav section > button')).toHaveLength(1)
        expect(container.querySelector('nav section > button')?.textContent).toBe('Operations1')
    })
})

describe('sidebar scroll indicator', () => {
    test('moves with navigation scrolling and can be dragged', async () => {
        const container = await render(<SidebarScrollHarness />)
        const sidebar = container.querySelector('aside')!
        const scrollContainer = container.querySelector<HTMLDivElement>(
            '#application-navigation-links',
        )!

        sidebar.getBoundingClientRect = () => new DOMRect(0, 0, 304, 800)
        scrollContainer.getBoundingClientRect = () => new DOMRect(0, 160, 304, 400)
        Object.defineProperty(scrollContainer, 'clientHeight', { value: 400 })
        Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1000 })

        await act(async () => {
            window.dispatchEvent(new Event('resize'))
        })

        const indicator = container.querySelector<HTMLElement>('[role="scrollbar"]')!
        expect(indicator).not.toBeNull()
        expect(indicator.getAttribute('aria-valuemax')).toBe('600')
        const initialTransform = indicator.style.transform

        await act(async () => {
            scrollContainer.scrollTop = 300
            scrollContainer.dispatchEvent(new Event('scroll'))
        })

        expect(indicator.style.transform).not.toBe(initialTransform)
        expect(indicator.getAttribute('aria-valuenow')).toBe('300')

        indicator.setPointerCapture = () => undefined
        indicator.hasPointerCapture = () => false

        await act(async () => {
            indicator.dispatchEvent(
                new PointerEvent('pointerdown', {
                    bubbles: true,
                    button: 0,
                    clientY: 200,
                    pointerId: 1,
                }),
            )
            indicator.dispatchEvent(
                new PointerEvent('pointermove', { bubbles: true, clientY: 250, pointerId: 1 }),
            )
        })

        expect(scrollContainer.scrollTop).toBeGreaterThan(300)
    })
})
