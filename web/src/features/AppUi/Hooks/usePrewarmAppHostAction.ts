import { useCallback } from 'react'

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
        (hostId: string, action: Pick<AppHostTableAction, 'installationId' | 'route'>) => {
            const app = ui?.apps.find((entry) => entry.installationId === action.installationId)
            if (
                !ui?.sessionId ||
                !app ||
                !supportsRemoteRendering(app) ||
                !isAppUiRouteAllowed(app, action.route)
            )
                return
            ui.framePool.prewarm({
                app,
                sessionId: ui.sessionId,
                slot: 'proxyHostTab',
                hostId,
                route: action.route,
            })
        },
        [ui],
    )
}
