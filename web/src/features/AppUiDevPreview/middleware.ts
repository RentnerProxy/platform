import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { z } from 'zod'

import { hasOwnerRole } from '@/server/Auth/Access/rbac.service.ts'
import { getCurrentSessionService } from '@/server/Auth/Access/sessions.service.ts'
import { getPublicOrigin } from '@/server/env.server.ts'
import type { AppUiDevPreviewStatus } from './Types/app-ui-dev-preview.types.ts'

const disabled = { directory: null, api: null, documentPath: null }

const statusInput = z.strictObject({ documentPath: z.string().max(128).nullable() })

/** Issue or renew the signed-in Owner's document path and report local configuration. */
export const readAppUiDevPreviewStatusHandler = createServerFn({ method: 'POST' })
    .validator((input: unknown) => statusInput.parse(input))
    .handler(async ({ data }): Promise<AppUiDevPreviewStatus> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        if (
            typeof RENTNERPROXY_APP_UI_DEV_PREVIEW === 'undefined' ||
            !RENTNERPROXY_APP_UI_DEV_PREVIEW
        )
            return disabled
        const origin = getPublicOrigin()
        if (!origin || getRequest().headers.get('origin') !== origin) return disabled
        // A failed lookup fails the call, so the page offers a retry instead of a disabled preview.
        const session = await getCurrentSessionService().catch(() => {
            throw new Error('The session could not be read.')
        })
        // The preview is owner-only; everyone else learns nothing about its configuration.
        if (!session || !hasOwnerRole(session.user.roles)) return disabled
        const { appUiDevApi, appUiDevDirectory, issueAppUiDevDocumentPath } =
            await import('@/server/AppRuntime/ui/dev-preview.server.ts')
        const directory = appUiDevDirectory() ?? null
        const documentPath = issueAppUiDevDocumentPath(session, data.documentPath)
        if (directory && !documentPath) throw new Error('The preview could not be opened.')
        return {
            directory,
            api: appUiDevApi()?.href ?? null,
            documentPath,
        }
    })
