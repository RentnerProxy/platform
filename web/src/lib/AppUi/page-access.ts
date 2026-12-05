import { appUiDefaultRoute } from './bridge.ts'
import type { AppUiPage, AppUiSummary } from './contract.ts'

type PageApp = Pick<
    AppUiSummary,
    'routes' | 'slots' | 'pages' | 'deniedRoutes' | 'extensionCatalog'
>

export function isAppUiRouteAllowed(
    app: Pick<AppUiSummary, 'routes' | 'deniedRoutes' | 'deniedHostActionRoutes'>,
    route: string,
    hostActionId?: string,
): boolean {
    const deniedRoutes =
        hostActionId === undefined
            ? app.deniedRoutes
            : (app.deniedHostActionRoutes ?? app.deniedRoutes)
    return app.routes.includes(route) && !deniedRoutes?.includes(route)
}

export function appPageDefaultRoute(app: PageApp): string | undefined {
    if (app.extensionCatalog !== undefined) {
        return app.pages.find(({ route }) => isAppUiRouteAllowed(app, route))?.route
    }
    if (!app.slots.includes('navigation')) return undefined
    const route = appUiDefaultRoute(app)
    return isAppUiRouteAllowed(app, route) ? route : undefined
}

/**
 * The route and slot an app page opens for a URL, or undefined when the user may not open it. An
 * app that declares extensions has a page only through `app.page`: it opens at the first page the
 * user may open, never as a search slot, and a page route the user may not open stays closed even
 * when typed into the URL. Slot-only apps need the slot requested by the URL.
 */
export function appPageRoute(
    app: PageApp,
    routeId: string | undefined,
    searchSlot: 'search' | undefined,
):
    | {
          readonly route: string
          readonly slot: 'navigation' | 'search'
          readonly platformView?: AppUiPage['platformView']
      }
    | undefined {
    if (searchSlot === 'search') {
        if (app.extensionCatalog !== undefined || !app.slots.includes('search')) return undefined
        const route = routeId ?? appUiDefaultRoute(app)
        return isAppUiRouteAllowed(app, route) ? { route, slot: 'search' } : undefined
    }

    const defaultRoute = appPageDefaultRoute(app)
    if (defaultRoute === undefined) return undefined
    const route = routeId ?? defaultRoute
    if (!isAppUiRouteAllowed(app, route)) return undefined
    const platformView =
        app.extensionCatalog !== undefined
            ? app.pages.find((page) => page.route === route)?.platformView
            : undefined
    return { route, slot: 'navigation', ...(platformView !== undefined && { platformView }) }
}
