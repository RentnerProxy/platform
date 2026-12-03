import { Link } from '@tanstack/react-router'
import { ArrowUp, ExternalLink, Package } from 'lucide-react'

import type { CatalogGrant, CatalogLifecycleInput } from '@/lib/AppCatalog/contract.ts'
import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { CatalogInstallationView } from '../Types/app-catalog.types.ts'
import ApprovedGrantList from './ApprovedGrantList.tsx'
import CatalogCrashLog from './CatalogCrashLog.tsx'

const statusColors = {
    running: 'bg-success-bg text-success-text',
    disabled: 'bg-surface-raised text-muted',
    recoveryRequired: 'bg-warning-text/10 text-warning-text',
    removing: 'bg-warning-text/10 text-warning-text',
    removed: 'bg-surface-raised text-muted',
    purging: 'bg-warning-text/10 text-warning-text',
} as const

export default function InstalledAppCard({
    app,
    canManage,
    canViewDiagnostics,
    onAction,
    onRevoke,
}: {
    app: CatalogInstallationView
    canManage: boolean
    canViewDiagnostics: boolean
    onAction: (app: CatalogInstallationView, request: CatalogLifecycleInput) => void
    onRevoke: (app: CatalogInstallationView, grant: CatalogGrant, label: string) => void
}) {
    const { t } = useTranslationStore()
    const {
        installation,
        name,
        publisher,
        canOpen,
        openRouteId,
        actions,
        blockedRelease,
        updateRequiresSource,
    } = app
    const displayState =
        installation.state === 'interrupted' ? 'recoveryRequired' : installation.state
    const showWithdrawal =
        installation.withdrawnByMaintainer &&
        (installation.state === 'running' ||
            installation.state === 'disabled' ||
            installation.state === 'recoveryRequired')

    return (
        <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4 rounded-2xl border border-border bg-surface-subtle p-4 sm:p-5">
            <div className="flex min-w-0 items-start gap-3">
                <span className="grid size-11 shrink-0 place-items-center rounded-xl border border-border bg-surface-raised text-muted">
                    <Package className="size-5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <h3 className="text-base font-bold wrap-anywhere text-ink">{name}</h3>
                        <span
                            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${statusColors[displayState]}`}
                        >
                            {t(`appCatalog.management.states.${displayState}`)}
                        </span>
                        {showWithdrawal ? (
                            <span className="rounded-full bg-warning-text/10 px-2.5 py-1 text-xs font-semibold text-warning-text">
                                {t('appCatalog.management.withdrawnByMaintainer')}
                            </span>
                        ) : null}
                    </div>
                    <p className="mt-1 text-sm wrap-anywhere text-muted">
                        {publisher
                            ? t('appCatalog.release', { publisher, version: installation.version })
                            : t('appCatalog.management.version', { version: installation.version })}
                    </p>
                    {showWithdrawal ? (
                        <p className="mt-1 text-sm wrap-anywhere text-muted">
                            {t('appCatalog.management.withdrawalDescription')}
                        </p>
                    ) : null}
                    {canManage && installation.recoveryError ? (
                        <p className="mt-1 text-sm wrap-anywhere text-warning-text">
                            {t(`appCatalog.management.errors.${installation.recoveryError}`)}
                        </p>
                    ) : null}
                    {blockedRelease ? (
                        <p className="mt-1 text-sm wrap-anywhere text-warning-text">
                            {t(`appCatalog.management.blocked.${blockedRelease.availability}`, {
                                version: blockedRelease.version,
                            })}
                        </p>
                    ) : null}
                    {installation.updateRequiresApproval && installation.update ? (
                        <p className="mt-1 text-sm wrap-anywhere text-warning-text">
                            {t('appCatalog.management.updateRequiresApproval', {
                                version: installation.update.version,
                            })}
                        </p>
                    ) : null}
                    {updateRequiresSource && installation.update ? (
                        <p className="mt-1 text-sm wrap-anywhere text-warning-text">
                            {t('appCatalog.management.updateRequiresSource', {
                                version: installation.update.version,
                            })}
                        </p>
                    ) : null}
                </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                {canOpen ? (
                    <Link
                        to="/apps/$installationId/{-$routeId}"
                        params={{
                            installationId: installation.installationId,
                            routeId: openRouteId,
                        }}
                        search={{}}
                        className={buttonClassName('secondary')}
                    >
                        <ExternalLink className="size-4" aria-hidden="true" />
                        {t('appCatalog.open')}
                    </Link>
                ) : null}
                {actions.map((request) => (
                    <button
                        key={request.action}
                        type="button"
                        className={buttonClassName(
                            request.action === 'update' ||
                                request.action === 'recover' ||
                                request.action === 'reinstall'
                                ? 'primary'
                                : request.action === 'purge'
                                  ? 'danger'
                                  : 'secondary',
                        )}
                        disabled={!canManage}
                        onClick={() => onAction(app, request)}
                    >
                        {request.action === 'update' ? (
                            <ArrowUp className="size-4" aria-hidden="true" />
                        ) : null}
                        {request.target &&
                        (request.action === 'update' || request.action === 'reinstall')
                            ? t(
                                  request.action === 'update'
                                      ? installation.updateRequiresApproval
                                          ? 'appCatalog.management.reviewUpdate'
                                          : 'appCatalog.management.updateTo'
                                      : 'appCatalog.management.reinstall',
                                  { version: request.target.version },
                              )
                            : t(`appCatalog.management.actions.${request.action}`)}
                    </button>
                ))}
            </div>
            <div className="basis-full empty:hidden">
                <ApprovedGrantList app={app} canManage={canManage} onRevoke={onRevoke} />
            </div>
            {canViewDiagnostics ? (
                <CatalogCrashLog installationId={installation.installationId} />
            ) : null}
        </li>
    )
}
