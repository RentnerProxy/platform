import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react'

import type { RemoteUiEvent } from '@/lib/AppUi/remote-tree.ts'
import type { AppUiRemoteEventDetail } from '@/lib/AppUi/session.ts'
import { isAppUiRouteAllowed } from '@/lib/AppUi/page-access.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { ModalActionButton } from '@/shared/Modal/Components/ModalActions.tsx'
import type {
    AppFramePool,
    AppFrameRequest,
    PooledFrame,
    PooledFrameState,
    PooledFrameView,
} from '../appFramePool.ts'
import AppContentSkeleton from './AppContentSkeleton.tsx'
import RemoteAppView from './RemoteAppView/index.tsx'

const opening: PooledFrameState = { phase: 'opening' }
const noFrame = () => () => undefined

/**
 * Shows a pooled frame of an app that renders remotely: the frame opened when the user pointed
 * at the app, or a new one. The app's tree is drawn here; its document stays in the pool.
 */
export default function PooledAppFrameView({
    pool,
    request,
    theme,
    fill,
    onNavigate,
    onRetry,
    onFrameRendering,
}: {
    readonly pool: AppFramePool
    readonly request: AppFrameRequest
    readonly theme: 'light' | 'dark'
    readonly fill: boolean | undefined
    readonly onNavigate: (route: string) => void
    /** The app draws its own document, which cannot be shown from the pool. */
    readonly onFrameRendering: () => void
    readonly onRetry: () => void
}) {
    const { t, locale } = useTranslationStore()
    const { app } = request
    const handleNavigate = (target: string) => {
        if (isAppUiRouteAllowed(app, target, request.hostActionId)) onNavigate(target)
    }
    const view = useRef<PooledFrameView>({ route: request.route, onNavigate: handleNavigate })
    useLayoutEffect(() => {
        view.current = { route: request.route, onNavigate: handleNavigate }
    })
    const [frame, setFrame] = useState<PooledFrame>()
    const opened = useRef(request)

    // The view takes the frame opened for its request, or opens one, and closes it when it goes.
    // A view is keyed by its request, so another session, generation or host is another view.
    // Taking it before the first paint shows a frame opened ahead without a skeleton in between.
    useLayoutEffect(() => {
        const adopted = pool.adopt(opened.current, view)
        setFrame(adopted)
        return () => pool.release(adopted)
    }, [pool])

    const state = useSyncExternalStore(
        frame?.subscribe ?? noFrame,
        () => frame?.state() ?? opening,
        () => opening,
    )

    // The context follows the view: a frame opened ahead hears the route and keys it shows.
    const permissionScope = app.permissionKeys.join(' ')
    useEffect(() => {
        if (state.phase !== 'open') return
        const permissionKeys = permissionScope === '' ? [] : permissionScope.split(' ')
        frame?.connection()?.sendContext({ theme, locale, route: request.route, permissionKeys })
    }, [frame, locale, permissionScope, request.route, state.phase, theme])

    const onEvent = useCallback(
        (node: string, event: RemoteUiEvent, detail: AppUiRemoteEventDetail) =>
            frame?.connection()?.sendRemoteEvent(node, event, detail),
        [frame],
    )

    const frameRendering = state.phase === 'open' && state.rendering === 'frame'
    useEffect(() => {
        if (frameRendering) onFrameRendering()
    }, [frameRendering, onFrameRendering])

    if (state.phase === 'ended')
        return (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-3">
                <output className="text-sm text-muted">{t('appUi.unavailable')}</output>
                {state.reason === 'disconnected' ? (
                    <ModalActionButton variant="secondary" onClick={onRetry}>
                        {t('common.retry')}
                    </ModalActionButton>
                ) : null}
            </div>
        )
    if (!frame || state.phase === 'opening' || frameRendering)
        return <AppContentSkeleton label={t('appUi.loading')} />
    return <RemoteAppView store={frame.store} onEvent={onEvent} fill={fill} />
}
