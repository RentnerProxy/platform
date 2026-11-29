import { toast } from '@rentnerkev/toasts'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'

import {
    appUiDefaultRoute,
    type AppUiDialogRequest,
    type AppUiRendering,
    type AppUiToast,
} from '@/lib/AppUi/bridge.ts'
import type { AppUiSlot, AppUiSummary } from '@/lib/AppUi/contract.ts'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'
import { createRemoteUiStore, type RemoteUiEvent } from '@/lib/AppUi/remote-tree.ts'
import {
    bindAppUiFrame,
    supportsRemoteRendering,
    type AppUiRemoteEventDetail,
    type AppUiRevocation,
} from '@/lib/AppUi/session.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { ModalActionButton } from '@/shared/Modal/Components/ModalActions.tsx'
import { useAppUi } from './AppUiProvider.tsx'
import { callAppUi } from '@/lib/AppUi/client.ts'
import { openAppUiHandler } from './middleware.ts'
import RemoteAppView from './Components/RemoteAppView/index.tsx'

type FrameProps = {
    app: AppUiSummary
    slot?: AppUiSlot | undefined
    hostId?: string | undefined
    route?: string | undefined
    onNavigate?: ((route: string) => void) | undefined
    /** Fill the height of a fixed-height container, such as a dialog body. */
    fill?: boolean | undefined
}

type AppFrameSource = { nonce: string; url: string; frameToken: string }

/** A toast an app asked for, always titled with the app's name so it never looks like the platform's. */
function showAppToast(appName: string, { tone, heading, text }: AppUiToast) {
    toast[tone](text, { title: heading ? `${appName} · ${heading}` : appName })
}

export default function AppUiFrame({ app, slot, hostId, route, onNavigate, fill }: FrameProps) {
    const sessionId = useAppUi()?.sessionId
    const [localRoute, setLocalRoute] = useState<string>()
    const [attempt, setAttempt] = useState(0)
    const current =
        route ??
        (localRoute && app.routes.includes(localRoute) ? localRoute : appUiDefaultRoute(app))

    if (!sessionId) return null

    // Routing updates the open document through the bridge.
    return (
        <AppUiMount
            key={JSON.stringify([
                sessionId,
                app.installationId,
                app.generation,
                slot,
                hostId,
                attempt,
            ])}
            sessionId={sessionId}
            app={app}
            slot={slot}
            hostId={hostId}
            route={current}
            fill={fill}
            onNavigate={onNavigate ?? setLocalRoute}
            onRetry={() => setAttempt((previous) => previous + 1)}
        />
    )
}

function AppUiMount({
    app,
    sessionId,
    slot,
    hostId,
    route,
    onNavigate,
    onRetry,
    fill,
}: FrameProps & {
    sessionId: string
    route: string
    onNavigate: (route: string) => void
    onRetry: () => void
}) {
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

    if (source === undefined)
        return <output className="block p-3 text-sm text-muted">{t('appUi.loading')}</output>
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
    route,
    fill,
    onNavigate,
    onDisconnect,
}: {
    app: AppUiSummary
    source: AppFrameSource
    slot: AppUiSlot | undefined
    route: string
    fill: boolean | undefined
    onNavigate: (route: string) => void
    onDisconnect: (reason: Exclude<AppUiRevocation, 'unmounted'>) => void
}) {
    const ui = useAppUi()
    const { t, locale } = useTranslationStore()
    const theme = ui?.theme ?? 'light'
    const iframe = useRef<HTMLIFrameElement>(null)
    const bridge = useRef<ReturnType<typeof bindAppUiFrame> | null>(null)
    // An app that may draw remotely shows nothing until its handshake says how it renders.
    const [rendering, setRendering] = useState<AppUiRendering | 'pending'>(() =>
        supportsRemoteRendering(app) ? 'pending' : 'frame',
    )
    const [remoteTree] = useState(createRemoteUiStore)
    const currentContext = useEffectEvent(() => ({
        theme,
        locale,
        route,
        permissionKeys: app.permissionKeys,
    }))
    // Keys match the manifest pattern, so the joined list changes exactly when the keys do.
    const permissionScope = app.permissionKeys.join(' ')
    const navigate = useEffectEvent(onNavigate)
    const dialog = useEffectEvent(
        (request: AppUiDialogRequest, settle: (outcome: 'confirmed' | 'cancelled') => void) => {
            ui?.openDialog({
                appName: app.name,
                dialogId: request.dialogId,
                mount: source.nonce,
                settle,
            })
        },
    )
    const revoke = useEffectEvent((reason: AppUiRevocation) => {
        ui?.cancelDialog(source.nonce)
        if (reason !== 'unmounted') onDisconnect(reason)
    })

    const onRemoteEvent = useCallback(
        (node: string, event: RemoteUiEvent, detail: AppUiRemoteEventDetail) =>
            bridge.current?.sendRemoteEvent(node, event, detail),
        [],
    )

    const bind = useEffectEvent((element: HTMLIFrameElement) =>
        bindAppUiFrame(element, source.nonce, app, {
            onConnected: (mode) => {
                setRendering(mode)
                return currentContext()
            },
            onRemoteMutate: (records) => remoteTree.apply(records),
            onToast: (message) => showAppToast(app.name, message),
            onNavigate: (target) => navigate(target),
            onDialog: (request, settle) => dialog(request, settle),
            onRevoked: (reason) => revoke(reason),
            onApiRequest: ({ requestId, operationId, idempotencyKey, payload }, signal) =>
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
                }),
        }),
    )

    useLayoutEffect(() => {
        const element = iframe.current
        if (!element) return
        const session = bind(element)
        bridge.current = session
        return () => {
            bridge.current = null
            session.close()
        }
    }, [])

    // The inventory poll updates the user's keys while the frame stays open.
    useEffect(() => {
        const permissionKeys = permissionScope === '' ? [] : permissionScope.split(' ')
        bridge.current?.sendContext({ theme, locale, route, permissionKeys })
    }, [locale, permissionScope, route, theme])

    // A remotely drawn app keeps running in its hidden frame, which never takes focus.
    return (
        <>
            <iframe
                ref={iframe}
                src={source.url}
                title={app.name}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                aria-hidden={rendering === 'frame' ? undefined : true}
                tabIndex={rendering === 'frame' ? undefined : -1}
                className={
                    rendering === 'frame'
                        ? `block w-full rounded-xl border border-border bg-surface ${slot === 'dashboardWidget' ? 'min-h-64' : 'min-h-96'} ${fill ? 'h-full' : ''}`
                        : 'hidden'
                }
            />
            {rendering === 'pending' ? (
                <output className="block p-3 text-sm text-muted">{t('appUi.loading')}</output>
            ) : null}
            {rendering === 'remote' ? (
                <RemoteAppView store={remoteTree} onEvent={onRemoteEvent} fill={fill} />
            ) : null}
        </>
    )
}
