import { useMemo, useState, type ReactNode } from 'react'

import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { Modal } from '@/shared/Modal/index.tsx'
import { AppDialogSurfaceContext } from '../appDialogSurfaceContext.ts'
import type { AppDialogChrome } from '../Types/app-dialog-surface.types.ts'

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
    // The user closed the dialog: the app's root dialog hears of it before the platform closes it.
    const close = () => {
        chrome?.onClose()
        onOpenChange(false)
    }

    return (
        <Modal
            open={open}
            onOpenChange={(next) => {
                if (next) onOpenChange(true)
                else close()
            }}
            closeDisabled={chrome?.closeDisabled ?? false}
            title={chrome?.heading ?? title}
            description={chrome?.description ?? description}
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
            <div className={chrome ? 'h-full' : 'h-full p-4'}>
                <AppDialogSurfaceContext value={surface}>{children}</AppDialogSurfaceContext>
            </div>
        </Modal>
    )
}
