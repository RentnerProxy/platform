import { useState } from 'react'

import { nativeText } from '@/lib/AppUi/native-presentation.ts'
import { isAppUiRouteAllowed } from '@/lib/AppUi/page-access.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { useAppUi } from '../AppUiProvider.tsx'
import type { AppHostActionDialogProps } from '../Types/app-host-table.types.ts'

/**
 * The app and action behind a host row action, read from the live inventory: if the app changes
 * or the user loses the action while the dialog is open, the dialog shows it as unavailable.
 */
export default function useAppHostActionDialogLogic({
    installationId,
    actionId,
}: Pick<AppHostActionDialogProps, 'installationId' | 'actionId'>) {
    const { locale } = useTranslationStore()
    const app = useAppUi()?.apps.find((entry) => entry.installationId === installationId)
    const action = app?.hostActions.find((entry) => entry.id === actionId)
    const [navigation, setNavigation] = useState<{ action: string; route: string }>()
    // The app may navigate inside the dialog; a new action starts at its own route again.
    const route =
        app &&
        navigation?.action === actionId &&
        isAppUiRouteAllowed(app, navigation.route, actionId)
            ? navigation.route
            : action?.route

    return {
        state: {
            app: app && action ? app : undefined,
            route,
            title: action ? nativeText(action.title, locale) : app?.name,
        },
        handler: {
            handleNavigate: (next: string) => setNavigation({ action: actionId, route: next }),
        },
    }
}
