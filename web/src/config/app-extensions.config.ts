/**
 * The extension target catalog this platform renders. Apps declare the catalog version they were
 * built against in `x-rentnerproxy-extensions`; every 1.x document is read, and entries for targets
 * this platform does not know are skipped.
 */
export const APP_EXTENSION_CATALOG = {
    version: '1.0.0',
    maxEntries: 32,
    maxPages: 8,
    maxHostColumns: 2,
    maxHostActions: 4,
} as const

/**
 * Host table extensions read one batch per visible page: the app answers `{ cells }` for the
 * `{ proxyHostIds }` it is asked about, and the platform refreshes them like built-in columns.
 */
export const APP_HOST_TABLE = {
    staleTimeMs: 10_000,
    refetchIntervalMs: 20_000,
    // Each app answers its columns within this share of the request's 10 s; a slower app shows
    // its own columns as unavailable while the other apps' columns still arrive.
    appTimeoutMs: 6_000,
    maxHosts: 100,
    maxCellText: 120,
} as const

/** How a host cell's status badge looks; each tone has a fixed platform icon and color. */
export const APP_HOST_CELL_TONES = [
    'positive',
    'negative',
    'warning',
    'neutral',
    'paused',
    'stale',
] as const

/** Units a host cell's measure may use; the platform formats the number for the user's locale. */
export const APP_HOST_CELL_UNITS = ['ms', 's', 'percent', 'count'] as const

/** Icons an app page may show in the navigation, named like their lucide-react icons. */
export const APP_EXTENSION_ICONS = [
    'activity',
    'archive',
    'bell',
    'boxes',
    'calendar',
    'chart-column',
    'chart-line',
    'cloud',
    'container',
    'cpu',
    'database',
    'file-text',
    'gauge',
    'globe',
    'hard-drive',
    'heart-pulse',
    'key-round',
    'layers',
    'list-checks',
    'lock',
    'mail',
    'map',
    'network',
    'puzzle',
    'radar',
    'route',
    'scale',
    'server',
    'settings',
    'shield',
    'shield-check',
    'terminal',
    'users-round',
    'workflow',
    'wrench',
    'zap',
] as const
