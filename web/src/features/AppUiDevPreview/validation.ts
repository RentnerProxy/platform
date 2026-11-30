import { z } from 'zod'

import { isAppUiPayload } from '@/lib/AppUi/bridge.ts'
import type { AppUiPayload } from '@/lib/AppUi/contract.ts'

const recordId = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const recordIds = /^[a-z0-9][a-z0-9_-]{0,63}(?:,[a-z0-9][a-z0-9_-]{0,63}){0,31}$/u
const keyList = /^(?:[a-z][a-z0-9-]{0,31}(?:,[a-z][a-z0-9-]{0,31}){0,63})?$/u

/** The UI bridge versions the platform offers, newest first. */
export const APP_UI_DEV_BRIDGES = ['1.3.0', '1.2.0', '1.1.0', '1.0.0'] as const

/** The preview settings in the URL; anything malformed falls back to a working default. */
export const appUiDevPreviewSearch = z.object({
    surface: z.enum(['page', 'dialog']).catch('page'),
    bridge: z.enum(APP_UI_DEV_BRIDGES).catch('1.3.0'),
    routes: z.string().regex(recordIds).catch('overview'),
    route: z.string().regex(recordId).optional().catch(undefined),
    keys: z.string().regex(keyList).catch(''),
    dialogs: z.string().regex(keyList).catch(''),
    name: z.string().trim().min(1).max(80).catch('App preview'),
    // A platform host ID is a UUID; the dev stubs of apps also use readable record IDs.
    host: z.string().regex(recordId).optional().catch(undefined),
})

export type AppUiDevPreviewSearch = z.infer<typeof appUiDevPreviewSearch>

/** What the dev server's call route answers; anything else counts as unavailable. */
export const appUiDevPreviewResult = z.union([
    z.object({ ok: z.literal(true), payload: z.custom<AppUiPayload>(isAppUiPayload) }),
    z.object({
        ok: z.literal(false),
        problem: z.object({
            requestId: z.string(),
            status: z.number().int(),
            code: z.string(),
            title: z.string(),
            type: z.string(),
        }),
    }),
])

/** Splits a comma list from the settings into its unique entries. */
export function listEntries(value: string) {
    return [...new Set(value.split(',').filter(Boolean))]
}
