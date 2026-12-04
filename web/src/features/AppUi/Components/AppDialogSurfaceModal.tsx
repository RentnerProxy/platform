import { useMemo, useState, type ReactNode } from 'react'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { Modal } from '@/shared/Modal/index.tsx'
import { ModalActionButton } from '@/shared/Modal/Components/ModalActions.tsx'
import { AppDialogSurfaceContext } from '../appDialogSurfaceContext.ts'
import useAppDialogEscape from '../Hooks/useAppDialogEscape.ts'
import type { AppDialogChrome } from '../Types/app-dialog-surface.types.ts'
import AppDialogCloseConfirmation from './AppDialogCloseConfirmation.tsx'

/**
 * A platform dialog an app frame is drawn in. An app drawn with the UI kit whose root is a dialog
 * fills its title, navigation and footer; otherwise the dialog shows `title`, `description` and
 * its own close button around the frame.
 */
export default function AppDialogSurfaceModal({
    open,
    onOpenChange,
    title,
    description,
    children,
}: {
    readonly open: boolean
    readonly onOpenChange: (open: boolean) => void
    readonly title: string
    readonly description: string
    readonly children: ReactNode
}) {
    const { t } = useTranslationStore()
    const [chrome, setChrome] = useState<AppDialogChrome | null>(null)
    const [navigation, setNavigation] = useState<HTMLDivElement | null>(null)
    const [footer, setFooter] = useState<HTMLDivElement | null>(null)
    const surface = useMemo(
        () => ({ setChrome, navigation, footer, close: () => onOpenChange(false) }),
        [footer, navigation, onOpenChange],
    )
    const closeDisabled = chrome?.closeDisabled ?? false
    const { state, handler } = useAppDialogEscape(open && closeDisabled, surface.close)
    // The app's root dialog hears about an ordinary close before the platform closes it.
    const close = () => {
        if (closeDisabled) return
        chrome?.onClose()
        surface.close()
    }

    return (
        <>
            <Modal
                open={open}
                onOpenChange={(next) => {
                    if (next) onOpenChange(true)
                    else close()
                }}
                closeDisabled={closeDisabled}
                onBlockedEscape={handler.openConfirmation}
                title={chrome?.heading ?? title}
                description={chrome?.description ?? description}
                size="xl"
                fixedHeight
                height="tall"
                navigation={chrome?.navigation ? <div ref={setNavigation} /> : undefined}
                footer={
                    <>
                        {chrome?.footer ? (
                            <div ref={setFooter} className="contents" />
                        ) : (
                            <ModalActionButton
                                variant="secondary"
                                disabled={closeDisabled}
                                onClick={close}
                            >
                                {t('appUi.hostTable.close')}
                            </ModalActionButton>
                        )}
                        {state.showEscape ? (
                            <ModalActionButton
                                variant="secondary"
                                onClick={handler.openConfirmation}
                            >
                                {t('appUi.remote.dialog.closeAnyway')}
                            </ModalActionButton>
                        ) : null}
                    </>
                }
            >
                <div className={chrome ? 'h-full' : 'h-full p-4'}>
                    <AppDialogSurfaceContext value={surface}>{children}</AppDialogSurfaceContext>
                </div>
            </Modal>
            <AppDialogCloseConfirmation
                open={open && state.confirming}
                blocked={closeDisabled}
                onOpenChange={handler.setConfirming}
                onConfirm={handler.forceClose}
            />
        </>
    )
}
