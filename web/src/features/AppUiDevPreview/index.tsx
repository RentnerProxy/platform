import AppDialogSurfaceModal from '@/features/AppUi/Components/AppDialogSurfaceModal.tsx'
import AppFrameView from '@/features/AppUi/Components/AppFrameView.tsx'
import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import PageHeader from '@/shared/Management/PageHeader.tsx'
import AppUiDevPreviewSettings from './Components/AppUiDevPreviewSettings.tsx'
import useAppUiDevPreviewLogic from './Hooks/useAppUiDevPreviewLogic.ts'
import type { AppUiDevPreviewPageProps } from './Types/app-ui-dev-preview.types.ts'

const notice =
    'rounded-xl border border-border bg-surface-subtle p-3 text-sm leading-relaxed text-muted'

/**
 * The dev server's preview of an app UI that is built locally: the platform draws it as a page or
 * as a host row dialog, the same way it draws an installed app.
 */
export default function AppUiDevPreviewPage(props: AppUiDevPreviewPageProps) {
    const { t } = useTranslationStore()
    const { state, setter, handler } = useAppUiDevPreviewLogic(props)
    const dialog = props.search.surface === 'dialog'
    const frame = state.ended ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-3">
            <output className="text-sm text-muted">
                {t('appUi.devPreview.ended', { reason: state.ended })}
            </output>
            <button
                type="button"
                className={buttonClassName('secondary')}
                onClick={handler.handleReload}
            >
                {t('appUi.devPreview.reload')}
            </button>
        </div>
    ) : state.frame ? (
        <AppFrameView
            key={state.frame.source.nonce}
            {...state.frame}
            slot={dialog ? 'proxyHostTab' : 'navigation'}
            fill={dialog}
        />
    ) : (
        <output className="block text-sm text-muted">{t('appUi.loading')}</output>
    )

    return (
        <section>
            <PageHeader
                eyebrow={t('appUi.devPreview.eyebrow')}
                title={t('appUi.devPreview.title')}
                description={t('appUi.devPreview.description')}
                action={
                    state.status?.directory ? (
                        <button
                            type="button"
                            className={buttonClassName('secondary')}
                            onClick={handler.handleReload}
                        >
                            {t('appUi.devPreview.reload')}
                        </button>
                    ) : null
                }
            />
            <div className="grid gap-6 xl:grid-cols-[22rem_minmax(0,1fr)]">
                <AppUiDevPreviewSettings
                    draft={state.draft}
                    onDraftChange={setter.setDraft}
                    onApply={handler.handleApply}
                />
                <div className="grid min-w-0 content-start gap-4">
                    {state.statusError ? (
                        <div className={`${notice} flex flex-wrap items-center gap-3`}>
                            <output>{t('appUi.devPreview.statusError')}</output>
                            <button
                                type="button"
                                className={buttonClassName('secondary')}
                                onClick={handler.handleRetryStatus}
                            >
                                {t('common.retry')}
                            </button>
                        </div>
                    ) : state.status === undefined ? (
                        <output className="block text-sm text-muted">{t('appUi.loading')}</output>
                    ) : null}
                    {state.status && !state.status.directory ? (
                        <p className={notice}>{t('appUi.devPreview.missingDirectory')}</p>
                    ) : null}
                    {state.status?.directory && !state.status.api ? (
                        <p className={notice}>{t('appUi.devPreview.missingApi')}</p>
                    ) : null}
                    {state.status?.directory && !dialog ? (
                        <div className="grid gap-4">
                            <h2 className="font-display text-2xl text-ink">{state.app.name}</h2>
                            {frame}
                        </div>
                    ) : null}
                    {state.status?.directory && dialog ? (
                        <>
                            <button
                                type="button"
                                className={buttonClassName('primary', 'w-fit')}
                                onClick={() => handler.handleDialogOpenChange(true)}
                            >
                                {t('appUi.devPreview.openDialog')}
                            </button>
                            <AppDialogSurfaceModal
                                open={state.dialogOpen}
                                onOpenChange={handler.handleDialogOpenChange}
                                title={state.app.name}
                                description={props.search.host ?? t('appUi.devPreview.noHost')}
                            >
                                {state.dialogOpen ? frame : null}
                            </AppDialogSurfaceModal>
                        </>
                    ) : null}
                </div>
            </div>
        </section>
    )
}
