import { createServerFn } from '@tanstack/react-start'
import { setResponseHeader } from '@tanstack/react-start/server'

import { getCurrentSessionService } from '@/server/Auth/Access/sessions.service.ts'
import { appUiDevApi, appUiDevDirectory } from '@/server/AppRuntime/ui/dev-preview.server.ts'
import type { AppUiDevPreviewStatus } from './Types/app-ui-dev-preview.types.ts'

/** Which parts of the app UI preview the dev server has; production always answers none. */
export const readAppUiDevPreviewStatusHandler = createServerFn({ method: 'GET' }).handler(
    async (): Promise<AppUiDevPreviewStatus> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        const session = await getCurrentSessionService().catch(() => null)
        if (!session) return { directory: null, api: null }
        return { directory: appUiDevDirectory() ?? null, api: appUiDevApi()?.href ?? null }
    },
)
