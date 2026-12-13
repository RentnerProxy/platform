import useAsyncAction from '@/shared/Feedback/Hooks/useAsyncAction.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from '@rentnerkev/toasts'
import {
    DOCKER_DISCOVERY_QUERY_KEY,
    DOCKER_DISCOVERY_LIVE_QUERY_KEYS,
    DOCKER_DISCOVERY_RECONCILE_PERMISSIONS,
    DOCKER_DISCOVERY_GUIDE_EXAMPLES,
} from '@/config/docker-discovery.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type {
    DiscoveryAction,
    DiscoveryOverview,
    DiscoveryRow,
} from '@/lib/DockerDiscovery/Types/management.types.ts'
import { invalidateProxyHostManagementCache } from '@/lib/Admin/ProxyHostManagement/proxyHostManagementCache.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import useLiveInvalidation from '@/shared/Live/Hooks/useLiveInvalidation.ts'
import useQueryRecovery from '@/shared/Live/Hooks/useQueryRecovery.ts'
import type {
    DockerDiscoveryPageProps,
    DiscoveryConfirmation,
    DiscoveryConnectionProps,
    DockerDiscoveryLogicResult,
    DiscoveryGuideMode,
} from '../Types/discovery-ui.types.ts'

export default function useDockerDiscoveryLogic({
    permissions,
    api,
    liveEnabled = true,
}: DockerDiscoveryPageProps): DockerDiscoveryLogicResult {
    const runAction = useAsyncAction()
    const { t } = useTranslationStore()
    const queryClient = useQueryClient()
    const hasViewPermission =
        permissions.includes(PERMISSIONS.DOCKER_DISCOVERY_VIEW) &&
        permissions.includes(PERMISSIONS.PROXY_HOSTS_VIEW)
    const hasReconcilePermissions = DOCKER_DISCOVERY_RECONCILE_PERMISSIONS.every((permission) =>
        permissions.includes(permission),
    )
    const [connection, setConnection] =
        useState<DockerDiscoveryLogicResult['state']['connection']>(null)
    const [confirmation, setConfirmation] = useState<DiscoveryConfirmation | null>(null)
    const [selection, setSelection] = useState<DiscoveryRow | null>(null)
    const [guide, setGuide] = useState(false)
    const [guideMode, setGuideMode] = useState<DiscoveryGuideMode>('native')
    const [busy, setBusy] = useState(false)
    const pending = useRef(false)
    const scope = api.scope
    const queryKey = useMemo(
        () =>
            scope === undefined
                ? DOCKER_DISCOVERY_QUERY_KEY
                : [...DOCKER_DISCOVERY_QUERY_KEY, scope],
        [scope],
    )
    const query = useQuery({
        queryKey,
        queryFn: api.status,
        enabled: hasViewPermission,
        retry: false,
        ...(scope !== undefined && { gcTime: 0 }),
    })
    const appAccessDenied =
        scope !== undefined &&
        (query.error?.message === 'errors.permission_denied' ||
            query.error?.message === 'errors.authentication_required')
    const canView = hasViewPermission && !appAccessDenied
    const canManage = canView && permissions.includes(PERMISSIONS.DOCKER_DISCOVERY_MANAGE)
    useQueryRecovery(query, hasViewPermission)
    useLiveInvalidation({
        topic: 'docker-discovery',
        query: {},
        enabled: canView && liveEnabled,
        queryKeys: DOCKER_DISCOVERY_LIVE_QUERY_KEYS,
    })
    const controllerUnavailable = canView && (query.isError || query.data?.snapshot === null)
    useEffect(() => {
        if (controllerUnavailable) {
            toast.error(t('admin.dockerDiscovery.errors.controller_unavailable'), {
                title: t('toast.titles.error'),
                dedupeKey: 'docker-discovery-controller',
            })
        }
    }, [controllerUnavailable, t])
    const overview = canView && (scope === undefined || !query.isError) ? query.data : undefined
    const snapshot = overview?.snapshot
    const ownership = overview?.management.ownership
    const canChange = canManage && ownership !== 'handoff'
    const canConfigure = canChange && overview?.management.canConfigure === true
    const canActivate = canConfigure && hasReconcilePermissions
    const canDetach = canChange && permissions.includes(PERMISSIONS.PROXY_HOSTS_UPDATE)
    const synchronizationRequested =
        (overview?.management.synchronizationRequested ?? overview?.management.enabled) === true
    const canDisable = canChange && synchronizationRequested
    const canDisconnect = canChange && snapshot?.configuration.settings.enabled === true
    const showConnection = canConfigure || canDisable || canDisconnect
    const canOpenConnection = (canConfigure && Boolean(snapshot)) || canDisable || canDisconnect
    // Never reopen a stale editor or confirmation when an export is aborted.
    if (ownership === 'handoff' && (connection || confirmation)) {
        setConnection(null)
        setConfirmation(null)
    }
    const ownershipNotice =
        ownership === 'handoff'
            ? 'admin.dockerDiscovery.ownership.handoff'
            : ownership === 'app'
              ? overview?.management.canConfigure
                  ? 'admin.dockerDiscovery.ownership.app'
                  : 'admin.dockerDiscovery.ownership.appRestricted'
              : ownership === 'platform'
                ? synchronizationRequested
                    ? 'admin.dockerDiscovery.ownership.retiredRequested'
                    : 'admin.dockerDiscovery.ownership.retired'
                : null
    const endpointUnavailable = canView && snapshot?.status === 'unavailable'
    useEffect(() => {
        if (endpointUnavailable) {
            toast.error(t('admin.dockerDiscovery.errors.endpoint_unavailable'), {
                title: t('toast.titles.error'),
                dedupeKey: 'docker-discovery-endpoint',
            })
        }
    }, [endpointUnavailable, t])
    const managementError = canView ? overview?.management.error : undefined
    useEffect(() => {
        if (managementError) {
            toast.error(t(`admin.dockerDiscovery.issues.${managementError}`), {
                title: t('toast.titles.error'),
                dedupeKey: `docker-discovery-issue-${managementError}`,
            })
        }
    }, [managementError, t])
    const available = Boolean(snapshot && !query.isError)
    const needsActivation =
        !overview?.management.enabled ||
        snapshot?.configuration.revision !== overview.management.connectorRevision ||
        snapshot?.status === 'paused' ||
        overview.management.error === 'authorization_required'
    const locked = busy || !overview || query.isError || ownership === 'handoff'
    const canEnable = canActivate && snapshot?.status === 'ready' && !snapshot.stale
    const canRetry = Boolean(
        canConfigure &&
        (!overview?.management.enabled || canActivate) &&
        snapshot?.configuration.settings.enabled &&
        overview?.management.error !== 'authorization_required',
    )
    const details =
        overview?.rows.find(
            (row) => row.key === selection?.key && row.containerId === selection.containerId,
        ) ??
        overview?.rows.find((row) => row.key === selection?.key) ??
        (selection ? { ...selection, state: 'unavailable' as const } : null)
    useEffect(() => {
        if (!hasViewPermission) {
            runAction(() => queryClient.cancelQueries({ queryKey }))
            queryClient.removeQueries({ queryKey })
        }
    }, [hasViewPermission, queryClient, queryKey, runAction])
    async function run(operation: () => Promise<unknown>, message: string): Promise<boolean> {
        if (pending.current || locked || !canChange) return false
        pending.current = true
        setBusy(true)
        try {
            await operation()
            toast.success(t(message), { title: t('toast.titles.success') })
            return true
        } catch (error) {
            const key = error instanceof Error ? error.message : ''
            toast.error(
                t(
                    /^(admin\.dockerDiscovery\.errors\.[a-zA-Z_]+|errors\.[a-zA-Z_]+)$/u.test(key)
                        ? key
                        : 'admin.dockerDiscovery.errors.requestFailed',
                ),
                { title: t('toast.titles.error') },
            )
            return false
        } finally {
            await Promise.allSettled([
                queryClient.invalidateQueries({ queryKey: DOCKER_DISCOVERY_QUERY_KEY }),
                invalidateProxyHostManagementCache(queryClient),
            ])
            pending.current = false
            setBusy(false)
        }
    }
    const latest = () => queryClient.getQueryData<DiscoveryOverview>(queryKey)
    const changed = () => {
        setConfirmation(null)
        toast.info(t('admin.dockerDiscovery.messages.changed'), { title: t('toast.titles.info') })
    }
    let confirmationDialog: DockerDiscoveryLogicResult['state']['confirmation'] = null
    switch (confirmation?.kind) {
        case 'enable':
            confirmationDialog = {
                title: t('admin.dockerDiscovery.confirm.enableTitle'),
                description: t('admin.dockerDiscovery.confirm.enableDescription', {
                    create: confirmation.create,
                    update: confirmation.update,
                }),
                label: t('admin.dockerDiscovery.actions.enable'),
            }
            break
        case 'detach':
            confirmationDialog = {
                title: t('admin.dockerDiscovery.confirm.detachTitle'),
                description: t('admin.dockerDiscovery.confirm.detachDescription', {
                    name: confirmation.name,
                }),
                label: t('admin.dockerDiscovery.actions.detach'),
                destructive: true,
            }
            break
        case 'bind_socket':
            confirmationDialog = {
                title: t('admin.dockerDiscovery.confirm.bindSocketTitle'),
                description: t('admin.dockerDiscovery.confirm.bindSocketDescription', {
                    endpoint: confirmation.endpoint,
                    source: confirmation.sourceId,
                    saved: confirmation.savedDomains.join(', ') || '—',
                    proposed: confirmation.proposedDomains.join(', ') || '—',
                }),
                label: t('admin.dockerDiscovery.actions.bindSocket'),
            }
            break
    }
    const saveConnection: DiscoveryConnectionProps['onSave'] = async (input) => {
        if (!canConfigure) return false
        const current = latest()
        if (
            !current?.snapshot ||
            current.snapshot.configuration.revision !== input.connectorRevision
        ) {
            changed()
            return false
        }
        const saved = await run(
            () => api.connect({ ...input, expectedRevision: current.management.revision }),
            'admin.dockerDiscovery.messages.connected',
        )
        if (saved) setConnection(null)
        return saved
    }
    return {
        state: {
            canView,
            canChange,
            canConfigure,
            showConnection,
            canOpenConnection,
            ownershipNotice,
            canActivate,
            canDetach,
            overview,
            available,
            locked,
            busy,
            loading: query.isPending,
            connectorStatus: query.isPending
                ? 'connecting'
                : !available
                  ? 'unavailable'
                  : (snapshot?.status ?? 'disabled'),
            needsActivation,
            canEnable,
            canDisable,
            canDisconnect,
            canRetry,
            connection,
            confirmation: confirmationDialog,
            guide,
            guideMode,
            details,
            candidate:
                snapshot?.candidates.find(
                    (candidate) => candidate.containerId === details?.containerId,
                ) ?? null,
            showRetry: Boolean(
                snapshot?.status === 'unavailable' ||
                Boolean(overview?.management.error) ||
                overview?.rows.some((row) => row.state === 'conflicted'),
            ),
        },
        handler: {
            openConnection: () => {
                if (locked || !canOpenConnection) return
                setConnection({
                    context:
                        canConfigure && snapshot
                            ? {
                                  endpoint: snapshot.configuration.settings.endpoint ?? '',
                                  connectorRevision: snapshot.configuration.revision,
                                  restorePaused: snapshot.status === 'paused',
                              }
                            : null,
                })
            },
            closeConnection: () => {
                if (!pending.current) setConnection(null)
            },
            saveConnection,
            disconnect: async () => {
                const current = latest()
                if (!current || locked || !canDisconnect) return false
                const saved = await run(
                    () =>
                        api.change({
                            expectedRevision: current.management.revision,
                            action: 'disconnect',
                        }),
                    'admin.dockerDiscovery.messages.disconnected',
                )
                if (saved) setConnection(null)
                return saved
            },
            openGuide: () => setGuide(true),
            closeGuide: () => setGuide(false),
            setGuideMode,
            copyExample: (mode, part) => {
                void Promise.resolve()
                    .then(() =>
                        navigator.clipboard.writeText(DOCKER_DISCOVERY_GUIDE_EXAMPLES[mode][part]),
                    )
                    .then(() =>
                        toast.success(t('admin.dockerDiscovery.messages.copied'), {
                            title: t('toast.titles.success'),
                        }),
                    )
                    .catch(() =>
                        toast.error(t('admin.dockerDiscovery.errors.copyFailed'), {
                            title: t('toast.titles.error'),
                        }),
                    )
            },
            showDetails: (row: DiscoveryRow) => setSelection(row),
            closeDetails: () => setSelection(null),
            askEnable: () => {
                if (!locked && canEnable && overview)
                    setConfirmation({
                        kind: 'enable',
                        revision: overview.management.revision,
                        previewToken: overview.previewToken,
                        ...overview.changes,
                    })
            },
            askDetach: (row: DiscoveryRow) => {
                if (!locked && canDetach && overview && row.hostId && row.state !== 'detached')
                    setConfirmation({
                        kind: 'detach',
                        revision: overview.management.revision,
                        key: row.key,
                        name: row.domains[0] ?? row.sourceId,
                    })
            },
            askBindSocket: (row: DiscoveryRow) => {
                const endpoint = snapshot?.configuration.settings.endpoint
                if (
                    locked ||
                    !canActivate ||
                    !overview ||
                    !endpoint?.startsWith('unix://') ||
                    row.state !== 'conflicted' ||
                    !row.socketBinding ||
                    !row.hostId ||
                    !row.containerId
                )
                    return
                setConfirmation({
                    kind: 'bind_socket',
                    revision: overview.management.revision,
                    previewToken: overview.previewToken,
                    key: row.key,
                    endpoint,
                    containerId: row.containerId,
                    hostId: row.hostId,
                    sourceId: row.sourceId,
                    savedDomains: [...row.socketBinding.domains],
                    proposedDomains: [...row.domains],
                })
            },
            closeConfirmation: (open: boolean) => {
                if (!open && !pending.current) setConfirmation(null)
            },
            confirm: async () => {
                const current = latest()
                if (!confirmation || locked || !current) return
                if (
                    current.management.revision !== confirmation.revision ||
                    ('previewToken' in confirmation &&
                        current.previewToken !== confirmation.previewToken)
                ) {
                    changed()
                    return
                }
                let action: DiscoveryAction
                let message: string
                const expectedRevision = confirmation.revision
                switch (confirmation.kind) {
                    case 'enable':
                        if (!canEnable) return
                        action = {
                            expectedRevision,
                            action: 'enable',
                            previewToken: confirmation.previewToken,
                        }
                        message = 'admin.dockerDiscovery.messages.enabled'
                        break
                    case 'detach':
                        if (!canDetach) return
                        action = { expectedRevision, action: 'detach', key: confirmation.key }
                        message = 'admin.dockerDiscovery.messages.detached'
                        break
                    case 'bind_socket': {
                        if (!canActivate) return
                        const eligible = current.rows.some(
                            (row) =>
                                row.key === confirmation.key &&
                                row.containerId === confirmation.containerId &&
                                row.hostId === confirmation.hostId &&
                                row.state === 'conflicted' &&
                                Boolean(row.socketBinding),
                        )
                        if (
                            !eligible ||
                            current.snapshot?.configuration.settings.endpoint !==
                                confirmation.endpoint
                        ) {
                            changed()
                            return
                        }
                        action = {
                            expectedRevision,
                            action: 'bind_socket',
                            key: confirmation.key,
                            previewToken: confirmation.previewToken,
                        }
                        message = 'admin.dockerDiscovery.messages.socketBound'
                        break
                    }
                }
                await run(() => api.change(action), message)
                setConfirmation(null)
            },
            disable: () => {
                const current = latest()
                if (!locked && canDisable && current)
                    runAction(() =>
                        run(
                            () =>
                                api.change({
                                    expectedRevision: current.management.revision,
                                    action: 'disable',
                                }),
                            'admin.dockerDiscovery.messages.disabled',
                        ),
                    )
            },
            retry: () => {
                const current = latest()
                if (!locked && canRetry && current)
                    runAction(() =>
                        run(
                            () =>
                                api.change({
                                    expectedRevision: current.management.revision,
                                    action: 'retry',
                                }),
                            'admin.dockerDiscovery.messages.retrying',
                        ),
                    )
            },
        },
    }
}
