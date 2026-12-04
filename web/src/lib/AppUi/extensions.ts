import { z } from 'zod'

import {
    APP_EXTENSION_CATALOG,
    APP_EXTENSION_ICONS,
    APP_HOST_CELL_TONES,
    APP_HOST_CELL_UNITS,
    APP_HOST_TABLE,
} from '@/config/app-extensions.config.ts'
import { NAVIGATION_GROUP_IDS } from '@/config/navigation.config.ts'
import { appUiDefaultRoute } from './bridge.ts'
import type {
    AppUiHostAction,
    AppUiHostCell,
    AppUiHostColumn,
    AppUiPage,
    AppUiSlot,
} from './contract.ts'
import { appRecordId } from './identifiers.ts'

const label = z.string().trim().min(1).max(60)
const appText = z.union([label, z.object({ en: label, de: label.optional() })])
const permissionKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u)
const catalogVersion = z.string().regex(/^1\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,5})$/u)

/*
 * Entries are read leniently: a later 1.x catalog may add optional members, which this platform
 * ignores. Required members are still checked, and the SDK validates the document strictly.
 */
const entry = {
    id: appRecordId,
    title: appText,
    permission: permissionKey.optional(),
    entry: appRecordId,
}
const target = z.discriminatedUnion('target', [
    z.object({
        ...entry,
        target: z.literal('app.page'),
        navigation: z.object({
            group: z.enum(NAVIGATION_GROUP_IDS),
            icon: z.enum(APP_EXTENSION_ICONS),
        }),
    }),
    // `entry` names the app operation that answers the column for a batch of hosts.
    z.object({
        ...entry,
        target: z.literal('proxyHosts.table.column'),
        action: appRecordId.optional(),
    }),
    // `entry` names the app route the action opens for one host.
    z.object({ ...entry, target: z.literal('proxyHosts.table.rowAction') }),
])
const extensionDocument = z.object({
    version: catalogVersion,
    extensions: z.array(z.unknown()).max(APP_EXTENSION_CATALOG.maxEntries),
})

type Restricted<T> = T & { permission?: string }

export type AppPageExtension = Restricted<AppUiPage>
export type AppHostColumnExtension = Restricted<AppUiHostColumn> & { operation: string }
export type AppHostActionExtension = Restricted<AppUiHostAction>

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
    readonly hostColumns: readonly AppHostColumnExtension[]
    readonly hostActions: readonly AppHostActionExtension[]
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
 * entries beyond a target's limit are skipped one by one; they never hide the app's other entries.
 */
export function resolveAppExtensions(app: AppExtensionSource): ResolvedAppExtensions | undefined {
    if (app.extensions === undefined) return undefined
    const document = extensionDocument.safeParse(app.extensions)
    if (!document.success) return undefined
    const ids = new Set<string>()
    const pages: AppPageExtension[] = []
    const hostColumns: AppHostColumnExtension[] = []
    const hostActions: AppHostActionExtension[] = []
    for (const candidate of document.data.extensions) {
        const parsed = target.safeParse(candidate)
        if (!parsed.success || ids.has(parsed.data.id)) continue
        const extension = parsed.data
        const { id, title, permission } = extension
        if (permission !== undefined && !app.permissionKeys.includes(permission)) continue
        const restricted = permission === undefined ? {} : { permission }
        if (extension.target === 'proxyHosts.table.column') {
            if (hostColumns.length === APP_EXTENSION_CATALOG.maxHostColumns) continue
            hostColumns.push({
                id,
                title,
                operation: extension.entry,
                ...(extension.action !== undefined && { action: extension.action }),
                ...restricted,
            })
        } else if (!app.routes.includes(extension.entry)) {
            continue
        } else if (extension.target === 'app.page') {
            if (pages.length === APP_EXTENSION_CATALOG.maxPages) continue
            const { group, icon } = extension.navigation
            pages.push({ id, route: extension.entry, title, group, icon, ...restricted })
        } else {
            if (hostActions.length === APP_EXTENSION_CATALOG.maxHostActions) continue
            hostActions.push({ id, title, route: extension.entry, ...restricted })
        }
        ids.add(id)
    }
    // A cell opens an action only when the app declares that action.
    for (const column of hostColumns) {
        if (column.action !== undefined && !hostActions.some(({ id }) => id === column.action))
            delete column.action
    }
    return {
        catalog: lowerVersion(document.data.version, APP_EXTENSION_CATALOG.version),
        pages,
        hostColumns,
        hostActions,
    }
}

function allowed<T extends { permission?: string }>(
    entries: readonly T[],
    heldKeys: readonly string[],
): Omit<T, 'permission'>[] {
    return entries
        .filter(({ permission }) => permission === undefined || heldKeys.includes(permission))
        .map(({ permission: _permission, ...rest }) => rest)
}

export interface AppUiExtensions {
    extensionCatalog?: string
    pages: AppUiPage[]
    deniedRoutes: string[]
    deniedHostActionRoutes?: string[]
    hostColumns: AppUiHostColumn[]
    hostActions: AppUiHostAction[]
}

/**
 * The extensions one user may use. An app that declares extensions gets exactly the entries it
 * declares and the user holds the permission for; a slot-only app keeps one entry in the apps
 * group for its navigation slot and adds nothing to the host table.
 */
export function appUiExtensions(
    app: AppExtensionSource,
    heldKeys: readonly string[],
): AppUiExtensions {
    const extensions = resolveAppExtensions(app)
    if (!extensions) {
        if (!app.slots.includes('navigation'))
            return { pages: [], deniedRoutes: [], hostColumns: [], hostActions: [] }
        const route = appUiDefaultRoute(app)
        return {
            pages: [{ id: 'navigation', route, title: app.name, group: 'apps', icon: 'puzzle' }],
            deniedRoutes: [],
            hostColumns: [],
            hostActions: [],
        }
    }
    const pages = allowed(extensions.pages, heldKeys)
    const hostActions = allowed(extensions.hostActions, heldKeys)
    const openPages = new Set(pages.map(({ route }) => route))
    const openActions = new Set(hostActions.map(({ route }) => route))
    const refusedPages = extensions.pages
        .map(({ route }) => route)
        .filter((route) => !openPages.has(route))
    const refusedActions = extensions.hostActions
        .map(({ route }) => route)
        .filter((route) => !openActions.has(route))
    // A grant can open a shared route on its own surface. Without an offered entry on that
    // surface, keep any refused route closed rather than treating it as an internal route.
    const deniedRoutes = [
        ...new Set([...refusedPages, ...refusedActions.filter((route) => !openPages.has(route))]),
    ].toSorted()
    const deniedHostActionRoutes = [
        ...new Set([...refusedActions, ...refusedPages.filter((route) => !openActions.has(route))]),
    ].toSorted()
    const hostActionRoutesDiffer =
        deniedRoutes.length !== deniedHostActionRoutes.length ||
        deniedRoutes.some((route, index) => route !== deniedHostActionRoutes[index])
    return {
        extensionCatalog: extensions.catalog,
        pages,
        deniedRoutes,
        ...(hostActionRoutesDiffer && { deniedHostActionRoutes }),
        hostColumns: allowed(extensions.hostColumns, heldKeys).map(
            ({ operation: _operation, action, ...column }): AppUiHostColumn =>
                action !== undefined && hostActions.some(({ id }) => id === action)
                    ? Object.assign(column, { action })
                    : column,
        ),
        hostActions,
    }
}

const hostCell = z.object({
    proxyHostId: z.uuid().refine((value) => value === value.toLowerCase()),
    status: z.object({ tone: z.enum(APP_HOST_CELL_TONES), label: appText }).optional(),
    text: z.string().trim().min(1).max(APP_HOST_TABLE.maxCellText).optional(),
    time: z.iso.datetime({ offset: true }).optional(),
    measure: z
        .object({
            value: z.number().min(-1e12).max(1e12),
            unit: z.enum(APP_HOST_CELL_UNITS),
        })
        .optional(),
})

/**
 * The cells of one column answer, keyed by host. Only the requested hosts count; a malformed or
 * repeated cell, or one that shows nothing, is dropped and its host shows no data.
 */
export function parseHostCells(
    cells: readonly unknown[],
    requested: ReadonlySet<string>,
): Record<string, AppUiHostCell> {
    const parsed: Record<string, AppUiHostCell> = {}
    const seen = new Set<string>()
    const repeated = new Set<string>()
    for (const candidate of cells) {
        const cell = hostCell.safeParse(candidate)
        if (!cell.success || !requested.has(cell.data.proxyHostId)) continue
        const { proxyHostId, status, text, time, measure } = cell.data
        if (seen.has(proxyHostId)) repeated.add(proxyHostId)
        seen.add(proxyHostId)
        const value: AppUiHostCell = {
            ...(status && { status }),
            ...(text !== undefined && { text }),
            ...(time !== undefined && { time }),
            ...(measure && { measure }),
        }
        if (Object.keys(value).length > 0) parsed[proxyHostId] = value
    }
    for (const id of repeated) delete parsed[id]
    return parsed
}
