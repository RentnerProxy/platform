export const APP_UI_PREFIX = '/__app-ui/'

/**
 * The dev server's preview of a locally built app UI. Production never serves it: the path then
 * reaches the normal asset handler, which knows no such frame token.
 */
export const APP_UI_DEV_TOKEN = 'dev-preview'
export const APP_UI_DEV_PREFIX = APP_UI_PREFIX + APP_UI_DEV_TOKEN + '/'
