import { useMemo, useState } from 'react'

import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { Modal } from '@/shared/Modal/index.tsx'
import AppUiFrame from '../AppUiFrame.tsx'
import { AppDialogSurfaceContext } from '../appDialogSurfaceContext.ts'
import useAppHostActionDialogLogic from '../Hooks/useAppHostActionDialogLogic.ts'
import type { AppHostActionDialogProps } from '../Types/app-host-table.types.ts'
import type { AppDialogChrome } from '../Types/app-dialog-surface.types.ts'

/**
 * A host row action of an app, opened in a platform dialog for that host. An app drawn with the UI
 * kit whose root is a dialog fills this dialog's title, navigation and footer itself.
 */
export default function AppHostActionDialog(props: AppHostActionDialogProps) {
    const { t } = useTranslationStore()
    const { state, handler } = useAppHostActionDialogLogic(props)
    const { onOpenChange } = props
    const [chrome, setChrome] = useState<AppDialogChrome | null>(null)
    const [navigation, setNavigation] = useState<HTMLDivElement | null>(null)
    const [footer, setFooter] = useState<HTMLDivElement | null>(null)
    const surface = useMemo(
        () => ({ setChrome, navigation, footer, close: () => onOpenChange(false) }),
        [footer, navigation, onOpenChange],
    )
    // The user closed the dialog: the app's root dialog hears of it before the platform closes it.
    const close = () => {
        chrome?.onClose()
        onOpenChange(false)
    }

    return (
        <Modal
            open={props.open}
            onOpenChange={(open) => {
                if (open) onOpenChange(true)
                else close()
            }}
            closeDisabled={chrome?.closeDisabled ?? false}
            title={chrome?.heading ?? state.title ?? t('appUi.unavailable')}
            description={chrome?.description ?? props.hostDomains.join(', ')}
            size="xl"
            fixedHeight
            height="tall"
            navigation={chrome?.navigation ? <div ref={setNavigation} /> : undefined}
            footer={
                chrome?.footer ? (
                    <div ref={setFooter} className="contents" />
                ) : (
                    <button type="button" className={buttonClassName('secondary')} onClick={close}>
                        {t('appUi.hostTable.close')}
                    </button>
                )
            }
        >
            {state.app && state.route ? (
                <div className={chrome ? 'h-full' : 'h-full p-4'}>
                    <AppDialogSurfaceContext value={surface}>
                        <AppUiFrame
                            app={state.app}
                            slot="proxyHostTab"
                            hostId={props.hostId}
                            route={state.route}
                            onNavigate={handler.handleNavigate}
                            fill
                        />
                    </AppDialogSurfaceContext>
                </div>
            ) : (
                <output className="block p-4 text-sm text-muted">{t('appUi.unavailable')}</output>
            )}
        </Modal>
    )
}
