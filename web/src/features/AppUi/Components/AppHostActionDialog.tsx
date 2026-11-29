import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { Modal } from '@/shared/Modal/index.tsx'
import AppUiFrame from '../AppUiFrame.tsx'
import useAppHostActionDialogLogic from '../Hooks/useAppHostActionDialogLogic.ts'
import type { AppHostActionDialogProps } from '../Types/app-host-table.types.ts'

/** A host row action of an app, opened in a platform dialog for that host. */
export default function AppHostActionDialog(props: AppHostActionDialogProps) {
    const { t } = useTranslationStore()
    const { state, handler } = useAppHostActionDialogLogic(props)

    return (
        <Modal
            open={props.open}
            onOpenChange={props.onOpenChange}
            title={state.title ?? t('appUi.unavailable')}
            description={props.hostDomains.join(', ')}
            size="xl"
            fixedHeight
            height="tall"
            footer={
                <button
                    type="button"
                    className={buttonClassName('secondary')}
                    onClick={() => props.onOpenChange(false)}
                >
                    {t('appUi.hostTable.close')}
                </button>
            }
        >
            {state.app && state.route ? (
                <div className="h-full p-4">
                    <AppUiFrame
                        app={state.app}
                        slot="proxyHostTab"
                        hostId={props.hostId}
                        route={state.route}
                        onNavigate={handler.handleNavigate}
                        fill
                    />
                </div>
            ) : (
                <output className="block p-4 text-sm text-muted">{t('appUi.unavailable')}</output>
            )}
        </Modal>
    )
}
