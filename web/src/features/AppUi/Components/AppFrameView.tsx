import { toast } from '@rentnerkev/toasts'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'

import type { AppUiRendering, AppUiToast } from '@/lib/AppUi/bridge.ts'
import { createRemoteUiStore, type RemoteUiEvent } from '@/lib/AppUi/remote-tree.ts'
import {
    bindAppUiFrame,
    supportsRemoteRendering,
    type AppUiRemoteEventDetail,
    type AppUiRevocation,
} from '@/lib/AppUi/session.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { AppFrameViewProps } from '../Types/app-frame-view.types.ts'
import RemoteAppView from './RemoteAppView/index.tsx'
import AppContentSkeleton from './AppContentSkeleton.tsx'

/** A toast an app asked for, always titled with the app's name so it never looks like the platform's. */
function showAppToast(appName: string, { tone, heading, text }: AppUiToast) {
    toast[tone](text, { title: heading ? `${appName} · ${heading}` : appName })
}

/**
 * An opened app frame and its bridge session. An app that renders remotely keeps running in the
 * frame, which stays hidden and out of the focus order, while the platform draws its tree.
 */
export default function AppFrameView({
    app,
    source,
    slot,
    route,
    fill,
    theme,
    onNavigate,
    onDisconnect,
    onApiRequest,
    onDialog,
    onEnded,
}: AppFrameViewProps) {
    const { t, locale } = useTranslationStore()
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
    const dialog = useEffectEvent(onDialog)
    const request = useEffectEvent(onApiRequest)
    const revoke = useEffectEvent((reason: AppUiRevocation) => {
        onEnded?.()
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
            onDialog: (next, settle) => dialog(next, settle),
            onRevoked: (reason) => revoke(reason),
            onApiRequest: (next, signal) => request(next, signal),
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

    const shown = rendering === 'frame'
    // The hidden attribute hides the frame even where no stylesheet applies.
    return (
        <>
            <iframe
                ref={iframe}
                src={source.url}
                title={app.name}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                hidden={!shown}
                aria-hidden={shown ? undefined : true}
                tabIndex={shown ? undefined : -1}
                className={
                    shown
                        ? `block w-full rounded-xl border border-border bg-surface ${slot === 'dashboardWidget' ? 'min-h-64' : 'min-h-96'} ${fill ? 'h-full' : ''}`
                        : undefined
                }
            />
            {rendering === 'pending' ? (
                <AppContentSkeleton label={t('appUi.loading')} />
            ) : null}
            {rendering === 'remote' ? (
                <RemoteAppView store={remoteTree} onEvent={onRemoteEvent} fill={fill} />
            ) : null}
        </>
    )
}
