import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { Modal } from '@/shared/Modal/index.tsx'
import { ModalActionButton } from '@/shared/Modal/Components/ModalActions.tsx'
import Tabs from '@/shared/Tabs/index.tsx'
import { AppDialogSurfaceContext } from '../../../appDialogSurfaceContext.ts'
import { AppPageHeadingContext } from '../../../appPageHeadingContext.ts'
import useAppDialogEscape from '../../../Hooks/useAppDialogEscape.ts'
import type { AppDialogSurface } from '../../../Types/app-dialog-surface.types.ts'
import AppDialogCloseConfirmation from '../../AppDialogCloseConfirmation.tsx'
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

function RemoteModalDialog(props: RemoteElementProps) {
    const properties = useRemoteProperties(uiKitCatalog['ui-dialog'].properties, props.entry)
    if (properties.open === false) return null
    // An app close followed by an open mounts a fresh dialog after a local dismissal.
    return <OpenRemoteModalDialog {...props} properties={properties} />
}

function OpenRemoteModalDialog({
    entry,
    children,
    slots,
    emit,
    properties: { heading, description, size, height },
}: RemoteElementProps & {
    readonly properties: ReturnType<(typeof uiKitCatalog)['ui-dialog']['properties']['parse']>
}) {
    const { t } = useTranslationStore()
    const blocked = useRemoteCloseBlocked(entry.id)
    const [body, setBody] = useState<HTMLDivElement | null>(null)
    const [dismissed, setDismissed] = useState(false)
    const [requested, setRequested] = useState(false)
    const closable = entry.listeners.includes('close')
    const { state, handler } = useAppDialogEscape(!dismissed && (blocked || requested), () =>
        setDismissed(true),
    )
    const { openConfirmation } = handler
    const requestClose = useCallback(() => {
        if (blocked) return
        if (!closable) {
            setDismissed(true)
        } else if (requested) {
            openConfirmation()
        } else {
            setRequested(true)
            emit('close')
        }
    }, [blocked, closable, emit, openConfirmation, requested])
    const dialog = useMemo(
        () => ({ scope: entry.id, requestClose, body }),
        [body, entry.id, requestClose],
    )
    return (
        <RemoteDialogContext value={dialog}>
            <Modal
                open={!dismissed}
                onOpenChange={(next) => {
                    if (!next) requestClose()
                }}
                closeDisabled={blocked}
                onBlockedEscape={openConfirmation}
                title={heading}
                description={description ?? null}
                size={size ?? 'md'}
                height={height ?? 'default'}
                fixedHeight={height === 'tall'}
                navigation={slots.navigation}
                footer={
                    slots.footer || state.showEscape ? (
                        <>
                            {slots.footer}
                            {state.showEscape ? (
                                <ModalActionButton variant="secondary" onClick={openConfirmation}>
                                    {t('appUi.remote.dialog.closeAnyway')}
                                </ModalActionButton>
                            ) : null}
                        </>
                    ) : undefined
                }
            >
                <RemoteDialogBody onBody={setBody}>{children}</RemoteDialogBody>
            </Modal>
            <AppDialogCloseConfirmation
                open={!dismissed && state.confirming}
                blocked={blocked}
                onOpenChange={handler.setConfirming}
                onConfirm={handler.forceClose}
            />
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
    const { t } = useTranslationStore()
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
                invalidLabel={t('admin.proxyHosts.form.tabs.hasErrors')}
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
    const page = useContext(AppPageHeadingContext)
    if (!tabs) return null
    const hidden = tabs.selected !== value
    return (
        <section
            role="tabpanel"
            id={`${tabs.idPrefix}-panel-${value}`}
            aria-labelledby={`${tabs.idPrefix}-tab-${value}`}
            hidden={hidden}
            tabIndex={0}
        >
            <AppPageHeadingContext value={hidden ? null : page}>
                <div className="grid min-w-0 gap-4">{children}</div>
            </AppPageHeadingContext>
        </section>
    )
}
