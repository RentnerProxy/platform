import { HOST_POOL_EDITOR } from '@/lib/AppUi/host-pool-editor.ts'
import HostPoolEditor from './HostPoolEditor.tsx'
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

    const nativePoolEditor =
        state.app?.appId === HOST_POOL_EDITOR.appId && props.actionId === HOST_POOL_EDITOR.actionId

    return (
        <AppDialogSurfaceModal
            open={props.open}
            onOpenChange={props.onOpenChange}
            title={state.title ?? t('appUi.unavailable')}
            description={props.hostDomains.join(', ')}
        >
            {nativePoolEditor && state.app ? (
                props.open &&
                state.app.hostActions.some(
                    ({ id, route }) =>
                        id === HOST_POOL_EDITOR.actionId && route === HOST_POOL_EDITOR.route,
                ) &&
                state.app.permissionKeys.includes(HOST_POOL_EDITOR.permission) ? (
                    <HostPoolEditor
                        onSaved={() => props.onOpenChange(false)}
                        key={JSON.stringify([
                            state.app.installationId,
                            state.app.generation,
                            props.hostId,
                        ])}
                        binding={{
                            installationId: state.app.installationId,
                            generation: state.app.generation,
                            hostId: props.hostId,
                        }}
                    />
                ) : null
            ) : state.app && state.route ? (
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
