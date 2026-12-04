import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { ConfirmDialog } from '@/shared/Modal/Components/ConfirmDialog.tsx'

export default function AppDialogCloseConfirmation({
    open,
    blocked,
    onOpenChange,
    onConfirm,
}: {
    readonly open: boolean
    readonly blocked: boolean
    readonly onOpenChange: (open: boolean) => void
    readonly onConfirm: () => void
}) {
    const { t } = useTranslationStore()
    return (
        <ConfirmDialog
            open={open}
            title={t('appUi.remote.dialog.closeAnyway')}
            description={t(
                blocked
                    ? 'appUi.remote.dialog.discardWarning'
                    : 'appUi.remote.dialog.unansweredClose',
            )}
            confirmLabel={t('appUi.remote.dialog.closeAnyway')}
            destructive={blocked}
            onOpenChange={onOpenChange}
            onConfirm={onConfirm}
        />
    )
}
