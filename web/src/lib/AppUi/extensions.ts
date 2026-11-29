import { z } from 'zod'

import { APP_EXTENSION_CATALOG, APP_EXTENSION_ICONS } from '@/config/app-extensions.config.ts'
import { NAVIGATION_GROUP_IDS } from '@/config/navigation.config.ts'
import type { AppUiPage, AppUiSlot } from './contract.ts'
import { appRecordId } from './identifiers.ts'

const label = z.string().trim().min(1).max(60)
const appText = z.union([label, z.object({ en: label, de: label.optional() })])
const permissionKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u)
const catalogVersion = z.string().regex(/^1\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,5})$/u)

/*
 * Entries are read leniently: a later 1.x catalog may add optional members, which this platform
 * ignores. Required members are still checked, and the SDK validates the document strictly.
 */
const appPageExtension = z.object({
    target: z.literal('app.page'),
    id: appRecordId,
    title: appText,
    permission: permissionKey.optional(),
    entry: appRecordId,
    navigation: z.object({
        group: z.enum(NAVIGATION_GROUP_IDS),
        icon: z.enum(APP_EXTENSION_ICONS),
    }),
})
const extensionDocument = z.object({
    version: catalogVersion,
    extensions: z.array(z.unknown()).max(APP_EXTENSION_CATALOG.maxEntries),
})

type AppPageExtension = AppUiPage & { permission?: string }

export interface AppExtensionSource {
    readonly name: string
    readonly slots: readonly AppUiSlot[]
    readonly routes: readonly string[]
    readonly permissionKeys: readonly string[]
    readonly extensions?: unknown
}

export interface ResolvedAppExtensions {
    /** The catalog version both sides understand: the lower of the app's and the platform's. */
    readonly catalog: string
    readonly pages: readonly AppPageExtension[]
}

function versionParts(version: string): number[] {
    return version.split('.').map(Number)
}

function lowerVersion(left: string, right: string): string {
    const [a, b] = [versionParts(left), versionParts(right)]
    const index = a.findIndex((part, position) => part !== b[position])
    return index === -1 || a[index]! < b[index]! ? left : right
}

/**
 * Reads the app's `x-rentnerproxy-extensions` document. An app without a readable 1.x document
 * keeps the slot behavior, so a document for a later major catalog falls back to its slots.
 * Entries for unknown targets, invalid entries, repeated IDs, undeclared routes or permissions and
 * pages beyond the limit are skipped one by one; they never hide the app's other extensions.
 */
export function resolveAppExtensions(app: AppExtensionSource): ResolvedAppExtensions | undefined {
    if (app.extensions === undefined) return undefined
    const document = extensionDocument.safeParse(app.extensions)
    if (!document.success) return undefined
    const ids = new Set<string>()
    const pages: AppPageExtension[] = []
    for (const entry of document.data.extensions) {
        const page = appPageExtension.safeParse(entry)
        if (!page.success || ids.has(page.data.id)) continue
        const { id, title, permission, entry: route, navigation } = page.data
        if (
            !app.routes.includes(route) ||
            (permission !== undefined && !app.permissionKeys.includes(permission)) ||
            pages.length === APP_EXTENSION_CATALOG.maxPages
        )
            continue
        ids.add(id)
        pages.push({
            id,
            route,
            title,
            group: navigation.group,
            icon: navigation.icon,
            ...(permission !== undefined && { permission }),
        })
    }
    return {
        catalog: lowerVersion(document.data.version, APP_EXTENSION_CATALOG.version),
        pages,
    }
}

/**
 * The pages one user may open. An app that declares extensions gets exactly the pages it declares
 * and the user holds the permission for; a slot-only app keeps one entry in the apps group.
 */
export function appUiPages(
    app: AppExtensionSource,
    heldKeys: readonly string[],
): { extensionCatalog?: string; pages: AppUiPage[] } {
    const extensions = resolveAppExtensions(app)
    if (!extensions) {
        if (!app.slots.includes('navigation')) return { pages: [] }
        const route = app.routes.includes('overview') ? 'overview' : (app.routes[0] ?? 'overview')
        return {
            pages: [{ id: 'navigation', route, title: app.name, group: 'apps', icon: 'puzzle' }],
        }
    }
    return {
        extensionCatalog: extensions.catalog,
        pages: extensions.pages
            .filter(({ permission }) => permission === undefined || heldKeys.includes(permission))
            .map(({ permission: _permission, ...page }) => page),
    }
}
