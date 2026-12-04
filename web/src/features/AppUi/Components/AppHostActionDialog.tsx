import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import AppUiFrame from '../AppUiFrame.tsx'
import useAppHostActionDialogLogic from '../Hooks/useAppHostActionDialogLogic.ts'
import type { AppHostActionDialogProps } from '../Types/app-host-table.types.ts'
import AppDialogSurfaceModal from './AppDialogSurfaceModal.tsx'

/**
 * A host row action of an app, opened in a platform dialog for that host. An app drawn with the UI
 * kit whose root is a dialog fills this dialog's title, navigation and footer itself.
 */
export default function AppHostActionDialog(props: AppHostActionDialogProps) {
    const { t } = useTranslationStore()
    const { state, handler } = useAppHostActionDialogLogic(props)

    return (
        <AppDialogSurfaceModal
            open={props.open}
            onOpenChange={props.onOpenChange}
            title={state.title ?? t('appUi.unavailable')}
            description={props.hostDomains.join(', ')}
        >
            {state.app && state.route ? (
                <AppUiFrame
                    app={state.app}
                    slot="proxyHostTab"
                    hostId={props.hostId}
                    hostActionId={props.actionId}
                    route={state.route}
                    onNavigate={handler.handleNavigate}
                    fill
                />
            ) : (
                <output className="block text-sm text-muted">{t('appUi.unavailable')}</output>
            )}
        </AppDialogSurfaceModal>
    )
}
