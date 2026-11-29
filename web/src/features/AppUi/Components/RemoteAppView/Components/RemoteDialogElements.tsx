import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import { Modal } from '@/shared/Modal/index.tsx'
import Tabs from '@/shared/Tabs/index.tsx'
import { AppDialogSurfaceContext } from '../../../appDialogSurfaceContext.ts'
import type { AppDialogSurface } from '../../../Types/app-dialog-surface.types.ts'
import { useRemoteCloseBlocked } from '../Hooks/useRemoteForm.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import useRemoteTabsLogic from '../Hooks/useRemoteTabsLogic.ts'
import {
    RemoteDialogContext,
    RemoteEmbeddedDialogContext,
    RemoteTabsContext,
} from '../remoteElementContexts.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'

/**
 * An app dialog. As the root of an app opened in a platform dialog it fills that dialog's title,
 * navigation and footer; anywhere else it opens a platform dialog the app controls with `open`.
 */
export function RemoteDialog(props: RemoteElementProps) {
    const embedded = useContext(RemoteEmbeddedDialogContext) === props.entry.id
    const surface = useContext(AppDialogSurfaceContext)
    if (embedded && surface) return <RemoteEmbeddedDialog {...props} surface={surface} />
    return <RemoteModalDialog {...props} />
}

// Tabs in the navigation slot draw their panels into the body, ahead of the other content.
function RemoteDialogBody({
    children,
    onBody,
}: {
    readonly children: RemoteElementProps['children']
    readonly onBody: (body: HTMLDivElement | null) => void
}) {
    return (
        <div className="grid min-w-0 gap-4">
            <div ref={onBody} className="contents" />
            {children}
        </div>
    )
}

function RemoteModalDialog({ entry, children, slots, emit }: RemoteElementProps) {
    const { heading, description, size, height, open } = useRemoteProperties(
        uiKitCatalog['ui-dialog'].properties,
        entry,
    )
    const blocked = useRemoteCloseBlocked(entry.id)
    const [body, setBody] = useState<HTMLDivElement | null>(null)
    // Without a close listener the app keeps its dialog open until it removes it.
    const closable = entry.listeners.includes('close')
    const requestClose = useCallback(() => {
        if (!blocked) emit('close')
    }, [blocked, emit])
    const dialog = useMemo(
        () => ({ scope: entry.id, requestClose, body }),
        [body, entry.id, requestClose],
    )
    return (
        <RemoteDialogContext value={dialog}>
            <Modal
                open={open ?? true}
                onOpenChange={(next) => {
                    if (!next) requestClose()
                }}
                closeDisabled={blocked || !closable}
                title={heading}
                description={description ?? null}
                size={size ?? 'md'}
                height={height ?? 'default'}
                fixedHeight={height === 'tall'}
                navigation={slots.navigation}
                footer={slots.footer}
            >
                <RemoteDialogBody onBody={setBody}>{children}</RemoteDialogBody>
            </Modal>
        </RemoteDialogContext>
    )
}

function RemoteEmbeddedDialog({
    entry,
    children,
    slots,
    emit,
    surface,
}: RemoteElementProps & { readonly surface: AppDialogSurface }) {
    const { heading, description, open } = useRemoteProperties(
        uiKitCatalog['ui-dialog'].properties,
        entry,
    )
    const blocked = useRemoteCloseBlocked(entry.id)
    const [body, setBody] = useState<HTMLDivElement | null>(null)
    const { setChrome, close } = surface
    const navigation = slots.navigation !== undefined
    const footer = slots.footer !== undefined
    const onClose = useCallback(() => emit('close'), [emit])

    useLayoutEffect(() => {
        setChrome({ heading, description, navigation, footer, closeDisabled: blocked, onClose })
    }, [blocked, description, footer, heading, navigation, onClose, setChrome])
    useLayoutEffect(() => () => setChrome(null), [setChrome])
    // `open: false` from the app closes the platform dialog it was drawn in.
    useEffect(() => {
        if (open === false) close()
    }, [close, open])

    const requestClose = useCallback(() => {
        if (blocked) return
        emit('close')
        close()
    }, [blocked, close, emit])
    const dialog = useMemo(
        () => ({ scope: entry.id, requestClose, body }),
        [body, entry.id, requestClose],
    )
    return (
        <RemoteDialogContext value={dialog}>
            <RemoteDialogBody onBody={setBody}>{children}</RemoteDialogBody>
            {surface.navigation && navigation
                ? createPortal(slots.navigation, surface.navigation)
                : null}
            {surface.footer && footer ? createPortal(slots.footer, surface.footer) : null}
        </RemoteDialogContext>
    )
}

export function RemoteTabs({ entry, children, emit }: RemoteElementProps) {
    const { label } = useRemoteProperties(uiKitCatalog['ui-tabs'].properties, entry)
    const { state, handler } = useRemoteTabsLogic(entry, emit)
    const dialog = useContext(RemoteDialogContext)
    const inNavigation = entry.slot === 'navigation'
    const tabs = useMemo(
        () => ({ idPrefix: state.idPrefix, selected: state.selected }),
        [state.idPrefix, state.selected],
    )
    const panels = <RemoteTabsContext value={tabs}>{children}</RemoteTabsContext>
    return (
        <>
            <Tabs
                variant={inNavigation ? 'plain' : 'bordered'}
                idPrefix={state.idPrefix}
                label={label}
                items={state.items}
                value={state.selected}
                onChange={handler.handleChange}
            />
            {inNavigation ? (dialog?.body ? createPortal(panels, dialog.body) : null) : panels}
        </>
    )
}

export function RemoteTabPanel({ entry, children }: RemoteElementProps) {
    const { value } = useRemoteProperties(uiKitCatalog['ui-tab-panel'].properties, entry)
    const tabs = useContext(RemoteTabsContext)
    if (!tabs) return null
    return (
        <section
            role="tabpanel"
            id={`${tabs.idPrefix}-panel-${value}`}
            aria-labelledby={`${tabs.idPrefix}-tab-${value}`}
            hidden={tabs.selected !== value}
            tabIndex={0}
        >
            <div className="grid min-w-0 gap-4">{children}</div>
        </section>
    )
}
