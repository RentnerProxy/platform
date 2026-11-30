import { Info, X } from 'lucide-react'

import type { RemoteFormCarry } from '@/lib/AppUi/remote-forms.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'

/** Tells the user that the app was updated while they had unsaved changes, and what came along. */
export default function CarriedDraftsNotice({
    carry,
    onDismiss,
}: {
    readonly carry: RemoteFormCarry
    readonly onDismiss: () => void
}) {
    const { t } = useTranslationStore()
    return (
        <output className="flex min-w-0 gap-3 rounded-xl border border-info-text/20 bg-info-bg p-4 text-sm leading-[1.5] text-info-text">
            <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <div className="grid min-w-0 flex-1 gap-1">
                <p className="m-0 font-bold">{t('appUi.remote.carriedDrafts.title')}</p>
                {carry.restored > 0 ? (
                    <p className="m-0">{t('appUi.remote.carriedDrafts.restored')}</p>
                ) : null}
                {carry.dropped.length > 0 ? (
                    <p className="m-0">
                        {t('appUi.remote.carriedDrafts.dropped', {
                            fields: carry.dropped.join(', '),
                        })}
                    </p>
                ) : null}
            </div>
            <button
                type="button"
                onClick={onDismiss}
                aria-label={t('appUi.remote.carriedDrafts.dismiss')}
                className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ring"
            >
                <X aria-hidden="true" className="size-4" />
            </button>
        </output>
    )
}
