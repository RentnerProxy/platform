import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useContext, useLayoutEffect } from 'react'

import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import {
    useRemoteCloseBlocked,
    useRemoteFormScope,
    useRemoteFormState,
} from '../Hooks/useRemoteForm.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import { useRemoteAppView } from '../Hooks/useRemoteUiEntry.ts'
import { RemoteDialogContext, RemoteFormContext } from '../remoteElementContexts.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'

/** A form whose draft the platform holds; its fields write into it and its actions save it. */
export function RemoteForm({ entry, children, emit }: RemoteElementProps) {
    const { id, values, version, readonly, pending, conflict } = useRemoteProperties(
        uiKitCatalog['ui-form'].properties,
        entry,
    )
    const { forms } = useRemoteAppView()
    const { t } = useTranslationStore()
    const scope = useRemoteFormScope()
    const state = useRemoteFormState(id)
    const submittable = entry.listeners.includes('submit')

    useLayoutEffect(() => forms.attach(id, scope), [forms, id, scope])
    useLayoutEffect(() => {
        forms.sync(
            id,
            {
                values,
                version,
                readonly: readonly === true,
                pending: pending === true,
                conflict: conflict === true,
                submittable,
            },
            {
                submit: (draft, saved) => emit('submit', { values: draft, version: saved }),
                change: (draft, dirty, valid) => emit('change', { values: draft, dirty, valid }),
            },
        )
    }, [conflict, emit, forms, id, pending, readonly, submittable, values, version])

    return (
        <RemoteFormContext value={id}>
            {/* No `<form>` element, so it never nests inside a platform form such as the host form. */}
            <div className="grid min-w-0 gap-5">
                {state?.conflict ? (
                    <p
                        role="alert"
                        className="m-0 rounded-xl border border-warning-text/20 bg-warning-bg p-4 text-sm text-warning-text"
                    >
                        {t('appUi.remote.form.conflict')}
                    </p>
                ) : null}
                {children}
            </div>
        </RemoteFormContext>
    )
}

/**
 * Save, discard and close for a form, drawn like the platform's own dialog footers: discard shows
 * only while the draft is dirty, and close waits until the dialog's forms are saved or discarded.
 */
export function RemoteFormActions({ entry, emit }: RemoteElementProps) {
    const { form, saveLabel, discardLabel, dirtyLabel, closeLabel } = useRemoteProperties(
        uiKitCatalog['ui-form-actions'].properties,
        entry,
    )
    const { forms } = useRemoteAppView()
    const state = useRemoteFormState(form)
    const dialog = useContext(RemoteDialogContext)
    const blocked = useRemoteCloseBlocked(dialog?.scope)
    const busy = state ? state.pending || state.awaiting : false
    const actions = (
        <>
            {state?.dirty ? (
                <>
                    <span className="mr-auto text-xs text-muted">{dirtyLabel}</span>
                    <button
                        type="button"
                        className={buttonClassName('secondary')}
                        disabled={busy}
                        onClick={() => forms.discard(form)}
                    >
                        {discardLabel}
                    </button>
                </>
            ) : null}
            {closeLabel && dialog ? (
                <button
                    type="button"
                    className={buttonClassName('secondary')}
                    disabled={blocked}
                    onClick={() => {
                        emit('close')
                        dialog.requestClose()
                    }}
                >
                    {closeLabel}
                </button>
            ) : null}
            {state?.submittable && !state.readonly ? (
                <button
                    type="button"
                    className={buttonClassName('primary')}
                    disabled={!state.canSubmit}
                    aria-busy={busy ? true : undefined}
                    onClick={() => forms.submit(form)}
                >
                    {saveLabel}
                </button>
            ) : null}
        </>
    )
    // In a dialog footer the buttons join the footer's own row; elsewhere they get one.
    if (entry.slot === 'footer') return actions
    return <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
}
