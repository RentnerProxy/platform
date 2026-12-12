import { Code2, Settings2 } from 'lucide-react'
import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import PageHeader from '@/shared/Management/PageHeader.tsx'
import ContentState from '@/shared/Management/ContentState.tsx'
import { ConfirmDialog } from '@/shared/Modal/Components/ConfirmDialog.tsx'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import useDockerDiscoveryLogic from './Hooks/useDockerDiscoveryLogic.ts'
import DiscoveryTable from './Components/DiscoveryTable/index.tsx'
import DiscoveryConnection from './Components/DiscoveryConnection/index.tsx'
import DiscoveryDetails from './Components/DiscoveryDetails.tsx'
import DiscoveryGuide from './Components/DiscoveryGuide.tsx'
import type { DockerDiscoveryPageProps } from './Types/discovery-ui.types.ts'

export default function DockerDiscoveryPage(props: DockerDiscoveryPageProps) {
    const { t } = useTranslationStore()
    const { state, handler } = useDockerDiscoveryLogic(props)
    return (
        <>
            <PageHeader
                eyebrow={t('admin.dockerDiscovery.page.eyebrow')}
                title={t('admin.dockerDiscovery.page.title')}
                description={t('admin.dockerDiscovery.page.description')}
                action={
                    state.canView ? (
                        <>
                            <button
                                type="button"
                                onClick={handler.openGuide}
                                className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-border bg-surface-raised px-3 text-sm font-bold text-ink-soft hover:bg-surface-hover"
                            >
                                <Code2 size={16} aria-hidden="true" />
                                {t('admin.dockerDiscovery.actions.guide')}
                            </button>
                            {state.showConnection ? (
                                <button
                                    type="button"
                                    onClick={handler.openConnection}
                                    disabled={state.locked || !state.canOpenConnection}
                                    className={buttonClassName('primary')}
                                >
                                    <Settings2 size={16} aria-hidden="true" />
                                    {t('admin.dockerDiscovery.actions.connection')}
                                </button>
                            ) : null}
                        </>
                    ) : undefined
                }
            />
            {state.ownershipNotice ? (
                <p className="mb-4 rounded-xl border border-border bg-surface-raised p-3 text-sm text-ink-soft">
                    {t(state.ownershipNotice)}
                </p>
            ) : null}
            {state.canView ? (
                <DiscoveryTable
                    rows={state.overview?.rows ?? []}
                    loading={state.loading}
                    locked={state.locked}
                    canDetach={state.canDetach}
                    canBindSocket={state.canActivate}
                    onDetails={handler.showDetails}
                    onDetach={handler.askDetach}
                    onBindSocket={handler.askBindSocket}
                />
            ) : (
                <ContentState
                    title={t('admin.dockerDiscovery.page.title')}
                    description={t('errors.permission_denied')}
                />
            )}
            {state.showConnection && state.connection ? (
                <DiscoveryConnection
                    context={state.connection.context}
                    runtime={{
                        status: state.connectorStatus,
                        endpoint: state.overview?.snapshot?.configuration.settings.endpoint ?? '',
                        locked: state.locked,
                        needsActivation: state.needsActivation,
                        canConfigure:
                            state.canConfigure &&
                            state.available &&
                            state.connection.context !== null,
                        canEnable: state.canEnable && state.connection.context !== null,
                        canDisable: state.canDisable,
                        canDisconnect: state.canDisconnect,
                        canRetry: state.canRetry && state.connection.context !== null,
                        showRetry: state.showRetry,
                        appliedStatus:
                            state.overview?.management.enabled && !state.needsActivation
                                ? state.overview.management.runtimeStatus
                                : null,
                    }}
                    api={props.api}
                    pending={state.busy}
                    onClose={handler.closeConnection}
                    onSave={handler.saveConnection}
                    onDisconnect={handler.disconnect}
                    onEnable={handler.askEnable}
                    onDisable={handler.disable}
                    onRetry={handler.retry}
                />
            ) : null}
            {state.canView && state.details ? (
                <DiscoveryDetails
                    row={state.details}
                    candidate={state.candidate}
                    onClose={handler.closeDetails}
                />
            ) : null}
            {state.canView && state.guide ? (
                <DiscoveryGuide
                    mode={state.guideMode}
                    onModeChange={handler.setGuideMode}
                    onClose={handler.closeGuide}
                    onCopy={handler.copyExample}
                />
            ) : null}
            <ConfirmDialog
                open={state.canChange && state.confirmation !== null}
                onOpenChange={handler.closeConfirmation}
                isPending={state.busy}
                onConfirm={handler.confirm}
                destructive={state.confirmation?.destructive ?? false}
                title={state.confirmation?.title ?? ''}
                description={
                    <span className="wrap-anywhere">{state.confirmation?.description}</span>
                }
                confirmLabel={state.confirmation?.label ?? ''}
            />
        </>
    )
}
