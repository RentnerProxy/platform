import { useCallback, useEffect, useEffectEvent, useMemo, useState } from 'react'

import { appUiDefaultRoute } from '@/lib/AppUi/bridge.ts'
import { isAppUiRouteAllowed } from '@/lib/AppUi/page-access.ts'
import type { AppUiSlot, AppUiSummary } from '@/lib/AppUi/contract.ts'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'
import { supportsRemoteRendering, type AppUiRevocation } from '@/lib/AppUi/session.ts'
import { AppDraftHandoffContext, draftHandoff, type KeptDrafts } from './appDraftHandoffContext.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { ModalActionButton } from '@/shared/Modal/Components/ModalActions.tsx'
import { appFramePermissionScope } from './appFramePool.ts'
import { useAppUi } from './AppUiProvider.tsx'
import { renewAppUiAssets } from './appUiAssetLease.ts'
import { callAppUi } from '@/lib/AppUi/client.ts'
import { openAppUiHandler } from './middleware.ts'
import AppFrameView from './Components/AppFrameView.tsx'
import PooledAppFrameView from './Components/PooledAppFrameView.tsx'
import { useAppUiAssetLease } from './Hooks/useAppUiAssetLease.ts'
import type { AppFrameSource as OpenedSource } from './Types/app-frame-view.types.ts'
import AppContentSkeleton from './Components/AppContentSkeleton.tsx'
import AppViewErrorBoundary from './Components/AppViewErrorBoundary.tsx'

type FrameProps = {
    app: AppUiSummary
    slot?: AppUiSlot | undefined
    hostId?: string | undefined
    hostActionId?: string | undefined
    route?: string | undefined
    onNavigate?: ((route: string) => void) | undefined
    /** Fill the height of a fixed-height container, such as a dialog body. */
    fill?: boolean | undefined
}

type AppFrameSource = OpenedSource & { frameToken: string }

export default function AppUiFrame({
    app,
    slot,
    hostId,
    hostActionId,
    route,
    onNavigate,
    fill,
}: FrameProps) {
    const sessionId = useAppUi()?.sessionId
    const [localRoute, setLocalRoute] = useState<string>()
    const [attempt, setAttempt] = useState(0)
    const permissionScope = appFramePermissionScope({ permissionKeys: app.permissionKeys })
    const defaultRoute = appUiDefaultRoute(app)
    const current =
        route ??
        [localRoute, defaultRoute, ...app.routes].find(
            (candidate) =>
                candidate !== undefined && isAppUiRouteAllowed(app, candidate, hostActionId),
        )
    // A new generation, a reconnect or a retry remounts the view below; drafts the user did not
    // save pass to the next view for the same session, app, slot, host and action.
    const identity =
        JSON.stringify([
            sessionId ?? null,
            app.installationId,
            slot ?? null,
            hostId ?? null,
            hostActionId ?? null,
        ]) +
        ':' +
        permissionScope
    // A holder the views write after render, from their layout effects; never read while rendering.
    const [kept] = useState<KeptDrafts>(() => ({ current: null }))
    const handoff = useMemo(() => draftHandoff(identity, kept), [identity, kept])

    if (!sessionId || current === undefined || !isAppUiRouteAllowed(app, current, hostActionId))
        return null

    // Routing updates the open document through the bridge.
    const retry = () => setAttempt((previous) => previous + 1)
    return (
        <AppDraftHandoffContext value={handoff}>
            <AppViewErrorBoundary
                key={JSON.stringify([
                    sessionId,
                    app.installationId,
                    app.generation,
                    slot,
                    hostId,
                    hostActionId,
                    permissionScope,
                    attempt,
                ])}
                onRetry={retry}
            >
                <AppUiMount
                    sessionId={sessionId}
                    app={app}
                    slot={slot}
                    hostId={hostId}
                    hostActionId={hostActionId}
                    route={current}
                    fill={fill}
                    onNavigate={onNavigate ?? setLocalRoute}
                    onRetry={retry}
                />
            </AppViewErrorBoundary>
        </AppDraftHandoffContext>
    )
}

type MountProps = FrameProps & {
    sessionId: string
    route: string
    onNavigate: (route: string) => void
    onRetry: () => void
}

/**
 * An app that renders remotely is shown from the frame pool, so a frame opened when the user
 * pointed at the app is ready by the time the view opens. An app that draws its own document
 * keeps a frame of its own in the view.
 */
function AppUiMount(props: MountProps) {
    const ui = useAppUi()
    const pool = ui?.framePool
    const [pooled, setPooled] = useState(
        () =>
            pool !== undefined &&
            supportsRemoteRendering(props.app) &&
            !pool.rendersOwnDocument(props.app),
    )
    const showOwnFrame = useCallback(() => setPooled(false), [])
    if (!pooled || !pool) return <OwnFrameMount {...props} />
    const { app, sessionId, slot, hostId, hostActionId, route, fill, onNavigate, onRetry } = props
    return (
        <PooledAppFrameView
            pool={pool}
            request={{ app, sessionId, slot, hostId, hostActionId, route }}
            theme={ui?.theme ?? 'light'}
            fill={fill}
            onNavigate={onNavigate}
            onRetry={onRetry}
            onFrameRendering={showOwnFrame}
        />
    )
}

function OwnFrameMount({
    app,
    sessionId,
    slot,
    hostId,
    hostActionId,
    route,
    onNavigate,
    onRetry,
    fill,
}: MountProps) {
    const inventory = useAppUi()
    const { t } = useTranslationStore()
    const [source, setSource] = useState<AppFrameSource | 'disconnected' | 'revoked'>()
    const { installationId, generation } = app
    const refresh = useEffectEvent(() => {
        void inventory?.refresh().catch(() => undefined)
    })

    useEffect(() => {
        const controller = new AbortController()
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
        const nonce = crypto.randomUUID()
        const fragment = new URLSearchParams({ nonce })
        if (slot) fragment.set('slot', slot)
        if (slot === 'proxyHostTab' && hostId) fragment.set('hostId', hostId)

        void openAppUiHandler({ data: { installationId, generation, sessionId }, signal })
            .then((result) => {
                if (controller.signal.aborted) return
                if (!result.ok) {
                    const { code, status } = result.problem
                    setSource(
                        code === 'frameRevoked' && status === 401 ? 'revoked' : 'disconnected',
                    )
                    if (code === 'staleGeneration' && status === 409) refresh()
                    return
                }
                const url = new URL(result.src, window.location.origin)
                if (
                    url.origin !== window.location.origin ||
                    !url.pathname.startsWith(APP_UI_PREFIX)
                ) {
                    setSource('disconnected')
                    return
                }
                url.hash = fragment.toString()
                setSource({ nonce, url: url.href, frameToken: result.frameToken })
            })
            .catch(() => {
                if (!controller.signal.aborted) setSource('disconnected')
            })

        return () => controller.abort()
    }, [generation, hostId, installationId, sessionId, slot])

    if (source === undefined) return <AppContentSkeleton label={t('appUi.loading')} />
    if (typeof source === 'string') {
        return (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-3">
                <output className="text-sm text-muted">{t('appUi.unavailable')}</output>
                {source === 'disconnected' ? (
                    <ModalActionButton variant="secondary" onClick={onRetry}>
                        {t('common.retry')}
                    </ModalActionButton>
                ) : null}
            </div>
        )
    }
    return (
        <OpenedAppFrame
            key={source.nonce}
            app={app}
            source={source}
            route={route}
            slot={slot}
            hostActionId={hostActionId}
            fill={fill}
            onNavigate={onNavigate}
            onDisconnect={(reason) => {
                setSource(reason === 'revoked' ? 'revoked' : 'disconnected')
                if (reason === 'stale') void inventory?.refresh().catch(() => undefined)
            }}
        />
    )
}

function OpenedAppFrame({
    app,
    source,
    slot,
    hostActionId,
    route,
    fill,
    onNavigate,
    onDisconnect,
}: {
    app: AppUiSummary
    source: AppFrameSource
    slot: AppUiSlot | undefined
    hostActionId: string | undefined
    route: string
    fill: boolean | undefined
    onNavigate: (route: string) => void
    onDisconnect: (reason: Exclude<AppUiRevocation, 'unmounted'>) => void
}) {
    const ui = useAppUi()
    useAppUiAssetLease(app, source.frameToken, renewAppUiAssets)
    // Operations go through the gateway with this frame's token; dialogs open in the platform.
    return (
        <AppFrameView
            app={app}
            source={source}
            slot={slot}
            hostActionId={hostActionId}
            route={route}
            fill={fill}
            theme={ui?.theme ?? 'light'}
            onNavigate={onNavigate}
            onDisconnect={onDisconnect}
            onApiRequest={({ requestId, operationId, idempotencyKey, payload }, signal) =>
                callAppUi({
                    data: {
                        installationId: app.installationId,
                        generation: app.generation,
                        frameToken: source.frameToken,
                        requestId,
                        operationId,
                        idempotencyKey,
                        payload,
                    },
                    signal,
                })
            }
            onDialog={(request, settle) =>
                ui?.openDialog({
                    appName: app.name,
                    dialogId: request.dialogId,
                    mount: source.nonce,
                    settle,
                })
            }
            onEnded={() => ui?.cancelDialog(source.nonce)}
        />
    )
}
