import { createServerFn } from '@tanstack/react-start'
import { setResponseHeader } from '@tanstack/react-start/server'

import { hasOwnerRole } from '@/server/Auth/Access/rbac.service.ts'
import { getCurrentSessionService } from '@/server/Auth/Access/sessions.service.ts'
import { appUiDevApi, appUiDevDirectory } from '@/server/AppRuntime/ui/dev-preview.server.ts'
import type { AppUiDevPreviewStatus } from './Types/app-ui-dev-preview.types.ts'

/** Which parts of the app UI preview the dev server has; production always answers none. */
export const readAppUiDevPreviewStatusHandler = createServerFn({ method: 'GET' }).handler(
    async (): Promise<AppUiDevPreviewStatus> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        // A failed lookup fails the call, so the page offers a retry instead of a disabled preview.
        const session = await getCurrentSessionService().catch(() => {
            throw new Error('The session could not be read.')
        })
        // The preview is owner-only; everyone else learns nothing about its configuration.
        if (!session || !hasOwnerRole(session.user.roles)) return { directory: null, api: null }
        return { directory: appUiDevDirectory() ?? null, api: appUiDevApi()?.href ?? null }
    },
)
