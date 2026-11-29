/**
 * The extension target catalog this platform renders. Apps declare the catalog version they were
 * built against in `x-rentnerproxy-extensions`; every 1.x document is read, and entries for targets
 * this platform does not know are skipped.
 */
export const APP_EXTENSION_CATALOG = {
    version: '1.0.0',
    maxEntries: 32,
    maxPages: 8,
} as const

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
