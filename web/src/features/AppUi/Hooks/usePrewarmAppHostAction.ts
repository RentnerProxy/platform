import { useCallback } from 'react'

import { HOST_POOL_EDITOR } from '@/lib/AppUi/host-pool-editor.ts'
import { isAppUiRouteAllowed } from '@/lib/AppUi/page-access.ts'
import { supportsRemoteRendering } from '@/lib/AppUi/session.ts'
import { useAppUi } from '../AppUiProvider.tsx'
import type { AppHostTableAction } from '../Types/app-host-table.types.ts'

/**
 * Opens the frame of a host row action the user is about to choose, so its dialog shows the app
 * ready. Only apps that render remotely can be opened ahead; the others open with their dialog.
 */
export default function usePrewarmAppHostAction() {
    const ui = useAppUi()
    return useCallback(
        (hostId: string, action: Pick<AppHostTableAction, 'installationId' | 'actionId'>) => {
            const app = ui?.apps.find((entry) => entry.installationId === action.installationId)
            const entry = app?.hostActions.find(({ id }) => id === action.actionId)
            if (
                !ui?.sessionId ||
                !app ||
                !entry ||
                (app.appId === HOST_POOL_EDITOR.appId && entry.id === HOST_POOL_EDITOR.actionId) ||
                !supportsRemoteRendering(app) ||
                !isAppUiRouteAllowed(app, entry.route, entry.id)
            )
                return
            ui.framePool.prewarm({
                app,
                sessionId: ui.sessionId,
                slot: 'proxyHostTab',
                hostId,
                hostActionId: entry.id,
                route: entry.route,
            })
        },
        [ui],
    )
}
