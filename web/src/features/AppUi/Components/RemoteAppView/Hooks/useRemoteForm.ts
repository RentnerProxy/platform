import { useCallback, useContext, useLayoutEffect, useState, useSyncExternalStore } from 'react'

import {
    readRemoteFormValue,
    type RemoteFieldRule,
    type RemoteFormValue,
} from '@/lib/AppUi/remote-forms.ts'
import type { RemoteUiElementEntry } from '@/lib/AppUi/remote-tree.ts'
import { RemoteDialogContext, RemoteFormContext } from '../remoteElementContexts.ts'
import type { RemoteFieldBinding } from '../Types/remote-app-view.types.ts'
import { useRemoteAppView } from './useRemoteUiEntry.ts'

/** The draft state of a form by its ID, or undefined while no such form is drawn. */
export function useRemoteFormState(id: string | undefined) {
    const { forms } = useRemoteAppView()
    const read = useCallback(() => (id === undefined ? undefined : forms.get(id)), [forms, id])
    return useSyncExternalStore(forms.subscribe, read, read)
}

/** Whether forms in the nearest dialog hold changes that must be saved or discarded first. */
export function useRemoteCloseBlocked(scope: string | undefined) {
    const { forms } = useRemoteAppView()
    const read = useCallback(
        () => (scope === undefined ? false : forms.blocksClose(scope)),
        [forms, scope],
    )
    return useSyncExternalStore(forms.subscribe, read, read)
}

/** The dialog scope new forms join; forms outside a dialog share the view's own scope. */
export function useRemoteFormScope() {
    return useContext(RemoteDialogContext)?.scope ?? ''
}

type FieldOptions<Value extends RemoteFormValue> = {
    readonly entry: RemoteUiElementEntry
    readonly name: string
    /** The field's own value, used outside a form and while the form has none for the name. */
    readonly own: Value | undefined
    readonly empty: Value
    readonly readOnly: boolean
    readonly disabled: boolean
    /** Narrows a draft value to this field's type; anything else counts as no value. */
    readonly read: (value: RemoteFormValue | undefined) => Value | undefined
    /** Memoized by the caller: a new rule object registers the field again. */
    readonly rule: RemoteFieldRule
}

/**
 * A field's value: the draft of its form, or its own value when it stands alone. Inside a form the
 * field's checks decide whether the form may be saved; a pending form keeps its fields still.
 */
export function useRemoteFieldBinding<Value extends RemoteFormValue>({
    entry,
    name,
    own,
    empty,
    readOnly,
    disabled,
    read,
    rule,
}: FieldOptions<Value>): RemoteFieldBinding<Value> {
    const { forms, idPrefix } = useRemoteAppView()
    const formId = useContext(RemoteFormContext)
    const form = useRemoteFormState(formId)
    const ownValue = own === undefined ? empty : own
    const [local, setLocal] = useState<Value>(ownValue)
    const [seen, setSeen] = useState(own)
    // A new value from the app replaces what the user typed into a field outside a form.
    if (!Object.is(seen, own)) {
        setSeen(own)
        setLocal(ownValue)
    }

    useLayoutEffect(
        () =>
            formId === undefined
                ? undefined
                : forms.registerField(formId, entry.id, name, rule, !readOnly && !disabled),
        [disabled, entry.id, formId, forms, name, readOnly, rule],
    )

    const setValue = useCallback(
        (value: Value) => {
            if (formId === undefined) setLocal(value)
            else forms.setValue(formId, name, value, rule.kind)
        },
        [formId, forms, name, rule.kind],
    )
    const submit = useCallback(() => {
        if (formId !== undefined) forms.submit(formId)
    }, [formId, forms])
    const inForm = formId !== undefined && form !== undefined
    const value = inForm ? read(readRemoteFormValue(form.draft, name)) : local
    return {
        submit,
        value: value === undefined ? ownValue : value,
        resetCount: form?.resetCount,
        setValue,
        readOnly: readOnly || (inForm && form.readonly),
        disabled: disabled || (inForm && (form.pending || form.awaiting)),
        id: `${idPrefix}-field-${entry.id}`,
    }
}
