import {
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react'

import type { AppUiApiRequest, AppUiDialogRequest } from '@/lib/AppUi/bridge.ts'
import type { AppUiProblem, AppUiResult } from '@/lib/AppUi/contract.ts'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'
import { bindAppUiFrame } from '@/lib/AppUi/session.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { AppFramePool, AppFrameRequest, PooledFrame } from '../appFramePool.ts'
import { showAppToast } from '../appUiToast.ts'
import { useAppUiAssetLease, type RenewAppUiAssets } from '../Hooks/useAppUiAssetLease.ts'

/** The document grant for a frame: its source and the token its operations carry. */
type AppFrameOpening =
    | { readonly ok: true; readonly src: string; readonly frameToken: string }
    | { readonly ok: false; readonly problem: Pick<AppUiProblem, 'code' | 'status'> }

/** How the pool opens documents and runs operations; the platform, fixtures and tests differ. */
export type AppFrameTransport = {
    readonly openSource: (request: AppFrameRequest, signal: AbortSignal) => Promise<AppFrameOpening>
    readonly renewAssets?: RenewAppUiAssets | undefined
    readonly callApi: (
        call: Pick<AppUiApiRequest, 'requestId' | 'operationId' | 'idempotencyKey' | 'payload'> & {
            readonly installationId: string
            readonly generation: number
            readonly frameToken: string
        },
        signal: AbortSignal,
    ) => Promise<AppUiResult>
}

type DialogHandlers = AppFrameTransport & {
    readonly theme: 'light' | 'dark'
    readonly openDialog: (dialog: {
        appName: string
        dialogId: string
        mount: string
        settle: (outcome: 'confirmed' | 'cancelled') => void
    }) => void
    readonly cancelDialog: (mount: string) => void
    readonly refresh: () => void
}

type FrameSource = { readonly url: string; readonly frameToken: string }

/**
 * The documents of the pooled app frames. They stay hidden and out of the focus order: an app
 * that renders remotely is drawn by the view that shows its frame, wherever that view is.
 */
export default function AppFramePoolHost({
    pool,
    ...handlers
}: DialogHandlers & { readonly pool: AppFramePool }) {
    const frames = useSyncExternalStore(pool.subscribe, pool.frames, pool.frames)
    return (
        <div hidden aria-hidden="true">
            {frames.map((frame) => (
                <PooledFrameDocument key={frame.nonce} frame={frame} pool={pool} {...handlers} />
            ))}
        </div>
    )
}

function PooledFrameDocument({
    frame,
    pool,
    theme,
    openDialog,
    cancelDialog,
    refresh,
    openSource,
    renewAssets,
    callApi,
}: DialogHandlers & { readonly frame: PooledFrame; readonly pool: AppFramePool }) {
    const { locale } = useTranslationStore()
    const { app, slot, hostId } = frame.request
    const iframe = useRef<HTMLIFrameElement>(null)
    const [source, setSource] = useState<FrameSource>()
    const { phase } = useSyncExternalStore(frame.subscribe, frame.state, frame.state)
    const ended = phase === 'ended'
    // The grant is already ticking while the browser loads assets and connects the bridge.
    useAppUiAssetLease(app, ended ? undefined : source?.frameToken, renewAssets)
    const refreshInventory = useEffectEvent(refresh)
    const open = useEffectEvent(openSource)

    useEffect(() => {
        const controller = new AbortController()
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
        const fragment = new URLSearchParams({ nonce: frame.nonce })
        if (slot) fragment.set('slot', slot)
        if (slot === 'proxyHostTab' && hostId) fragment.set('hostId', hostId)
        void open(frame.request, signal)
            .then((result) => {
                if (controller.signal.aborted) return
                if (!result.ok) {
                    const { code, status } = result.problem
                    if (code === 'staleGeneration' && status === 409) refreshInventory()
                    pool.update(frame, {
                        phase: 'ended',
                        reason:
                            code === 'frameRevoked' && status === 401 ? 'revoked' : 'disconnected',
                    })
                    return
                }
                const url = new URL(result.src, window.location.origin)
                if (
                    url.origin !== window.location.origin ||
                    !url.pathname.startsWith(APP_UI_PREFIX)
                ) {
                    pool.update(frame, { phase: 'ended', reason: 'disconnected' })
                    return
                }
                url.hash = fragment.toString()
                setSource({ url: url.href, frameToken: result.frameToken })
            })
            .catch(() => {
                if (!controller.signal.aborted)
                    pool.update(frame, { phase: 'ended', reason: 'disconnected' })
            })
        return () => controller.abort()
    }, [frame, hostId, pool, slot])

    const bind = useEffectEvent((element: HTMLIFrameElement, { frameToken }: FrameSource) =>
        bindAppUiFrame(element, frame.nonce, app, {
            onConnected: (rendering) => {
                pool.update(frame, { phase: 'open', rendering })
                return {
                    theme,
                    locale,
                    route: frame.view()?.route ?? frame.request.route,
                    permissionKeys: app.permissionKeys,
                }
            },
            onRemoteMutate: (records) => frame.store.apply(records),
            // Until a view shows the frame, the app cannot talk to the user, and what it tries
            // does not use up the toasts it may show once it is shown.
            mayToast: () => frame.view() !== null,
            onToast: (message) => showAppToast(app.name, message),
            onNavigate: (route) => frame.view()?.onNavigate(route),
            onDialog: (request: AppUiDialogRequest, settle) => {
                if (!frame.view()) {
                    settle('cancelled')
                    return
                }
                openDialog({
                    appName: app.name,
                    dialogId: request.dialogId,
                    mount: frame.nonce,
                    settle,
                })
            },
            onApiRequest: ({ requestId, operationId, idempotencyKey, payload }, signal) =>
                callApi(
                    {
                        installationId: app.installationId,
                        generation: app.generation,
                        frameToken,
                        requestId,
                        operationId,
                        idempotencyKey,
                        payload,
                    },
                    signal,
                ),
            onRevoked: (reason) => {
                cancelDialog(frame.nonce)
                if (reason === 'unmounted') return
                if (reason === 'stale') refresh()
                pool.update(frame, {
                    phase: 'ended',
                    reason: reason === 'revoked' ? 'revoked' : 'disconnected',
                })
            },
        }),
    )

    useLayoutEffect(() => {
        const element = iframe.current
        if (ended || !element || !source) return
        const session = bind(element, source)
        pool.connect(frame, session)
        return () => {
            pool.connect(frame, null)
            session.close()
        }
    }, [ended, frame, pool, source])

    return source && !ended ? (
        <iframe
            ref={iframe}
            src={source.url}
            title={app.name}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            hidden
            tabIndex={-1}
        />
    ) : null
}
