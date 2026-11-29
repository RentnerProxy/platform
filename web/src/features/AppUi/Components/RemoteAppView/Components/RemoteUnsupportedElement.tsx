import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'

/** A UI kit element this platform version cannot draw yet; its subtree stays out of the page. */
export default function RemoteUnsupportedElement() {
    const { t } = useTranslationStore()
    return (
        <output className="block rounded-xl border border-dashed border-border-strong p-3 text-sm text-muted">
            {t('appUi.remote.unsupported')}
        </output>
    )
}
