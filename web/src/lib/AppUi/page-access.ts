import { appUiDefaultRoute } from './bridge.ts'
import type { AppUiSlot, AppUiSummary } from './contract.ts'

type PageApp = Pick<
    AppUiSummary,
    'routes' | 'slots' | 'pages' | 'deniedRoutes' | 'extensionCatalog'
>

/**
 * The route and slot an app page opens for a URL, or undefined when the user may not open it. An
 * app that declares extensions has a page only through `app.page`: it opens at the first page the
 * user may open, never as a search slot, and a page route the user may not open stays closed even
 * when typed into the URL. Other routes of the app stay reachable from inside its pages.
 */
export function appPageRoute(
    app: PageApp,
    routeId: string | undefined,
    searchSlot: 'search' | undefined,
): { readonly route: string; readonly slot: AppUiSlot | undefined } | undefined {
    const extended = app.extensionCatalog !== undefined
    if (extended && (app.pages.length === 0 || searchSlot !== undefined)) return undefined
    if (searchSlot === 'search' && !app.slots.includes('search')) return undefined
    const route = routeId ?? (extended ? app.pages[0]?.route : undefined) ?? appUiDefaultRoute(app)
    if (!app.routes.includes(route) || app.deniedRoutes?.includes(route)) return undefined
    return { route, slot: searchSlot ?? (app.pages.length > 0 ? 'navigation' : undefined) }
}
