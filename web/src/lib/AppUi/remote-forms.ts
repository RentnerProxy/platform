/*
 * The drafts of the forms a remotely rendered app draws. The app sends saved values with a version;
 * the platform holds what the user types, knows whether it is dirty and valid, and tells the app
 * through events. A new version resets the draft; the same version with new values keeps the
 * fields the user changed.
 */

export type RemoteFormValue = string | number | boolean | null
export type RemoteFormValues = Readonly<Record<string, RemoteFormValue>>

export function readRemoteFormValue(values: RemoteFormValues, name: string) {
    return Object.hasOwn(values, name) ? values[name] : undefined
}

/** The checks of one field, from its UI kit properties. */
export type RemoteFieldRule =
    | {
          readonly kind: 'text'
          readonly required: boolean
          readonly minLength?: number | undefined
          readonly maxLength?: number | undefined
          readonly format?: 'email' | 'url' | undefined
      }
    | {
          readonly kind: 'number'
          readonly required: boolean
          readonly min?: number | undefined
          readonly max?: number | undefined
          readonly step?: number | undefined
          /** The user typed something that is no number yet. */
          readonly unreadable: boolean
      }
    | { readonly kind: 'toggle' }
    | { readonly kind: 'select'; readonly required: boolean; readonly options: readonly string[] }

export type RemoteFormProps = {
    readonly values: RemoteFormValues
    readonly version: string
    readonly readonly: boolean
    readonly pending: boolean
    readonly conflict: boolean
    /** The app listens to submit; without it the form cannot be saved. */
    readonly submittable: boolean
}

export type RemoteFormState = RemoteFormProps & {
    readonly draft: RemoteFormValues
    /** Changes when the app or the user resets the draft, even if its values stay the same. */
    readonly resetCount: number
    readonly dirty: boolean
    readonly valid: boolean
    /** A submit was sent and the app has not answered with a form update yet. */
    readonly awaiting: boolean
    readonly canSubmit: boolean
}

type RemoteFieldKind = RemoteFieldRule['kind']
type CarriedField = { readonly value: RemoteFormValue; readonly kind: RemoteFieldKind }
type CarriedFields = Readonly<Record<string, CarriedField>>

/** Fields the user changed but did not save, per form ID, carried to a new app generation. */
export type RemoteFormDrafts = ReadonlyMap<string, CarriedFields>

/** What the drafts carried from the previous app generation became in this one. */
export type RemoteFormCarry = {
    /** Forms whose carried changes were set again. */
    readonly restored: number
    /** Changed fields without a compatible, writable field in the new form. */
    readonly dropped: readonly string[]
}

export type RemoteFormHandlers = {
    readonly submit: (values: RemoteFormValues, version: string) => void
    readonly change: (values: RemoteFormValues, dirty: boolean, valid: boolean) => void
}

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
// A submit the app never answers unblocks the save button again after this long.
const defaultAwaitingTimeoutMs = 10_000

function isWebUrl(value: string) {
    try {
        const url = new URL(value)
        return url.protocol === 'https:' || url.protocol === 'http:'
    } catch {
        return false
    }
}

/** Whether a field's value passes the checks its UI kit properties declare. */
export function isRemoteFieldValid(rule: RemoteFieldRule, value: RemoteFormValue | undefined) {
    switch (rule.kind) {
        case 'toggle':
            return value === undefined || value === null || typeof value === 'boolean'
        case 'select':
            if (value === undefined || value === null || value === '') return !rule.required
            return typeof value === 'string' && rule.options.includes(value)
        case 'number': {
            if (rule.unreadable) return false
            if (value === undefined || value === null) return !rule.required
            if (typeof value !== 'number' || !Number.isFinite(value)) return false
            if (rule.min !== undefined && value < rule.min) return false
            if (rule.max !== undefined && value > rule.max) return false
            if (rule.step === undefined) return true
            const steps = (value - (rule.min ?? 0)) / rule.step
            return Math.abs(steps - Math.round(steps)) < 1e-9
        }
        case 'text': {
            if (value === undefined || value === null || value === '') return !rule.required
            if (typeof value !== 'string') return false
            if (rule.minLength !== undefined && value.length < rule.minLength) return false
            if (rule.maxLength !== undefined && value.length > rule.maxLength) return false
            if (rule.format === 'email') return emailPattern.test(value)
            if (rule.format === 'url') return isWebUrl(value)
            return true
        }
    }
}

function sameValues(left: RemoteFormValues, right: RemoteFormValues) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    for (const key of keys)
        if (!Object.is(readRemoteFormValue(left, key), readRemoteFormValue(right, key)))
            return false
    return true
}

type FormRecord = {
    props: RemoteFormProps | undefined
    draft: RemoteFormValues
    draftKinds: Map<string, RemoteFieldKind>
    resetCount: number
    scope: string
    attachments: number
    fields: Map<
        string,
        { readonly name: string; rule: RemoteFieldRule; readonly writable: boolean }
    >
    handlers: RemoteFormHandlers | undefined
    awaiting: boolean
    timer: ReturnType<typeof setTimeout> | undefined
    snapshot: RemoteFormState | undefined
}

export type RemoteFormStore = ReturnType<typeof createRemoteFormStore>

/** The form drafts of one drawn app, keyed by form ID; forms with the same ID share one draft. */
export function createRemoteFormStore({
    awaitingTimeoutMs = defaultAwaitingTimeoutMs,
}: { readonly awaitingTimeoutMs?: number } = {}) {
    const forms = new Map<string, FormRecord>()
    const listeners = new Set<() => void>()
    // Draft fields can wait for both their form and their own registration.
    let carried = new Map<string, Map<string, CarriedField>>()
    const restoredForms = new Set<string>()
    let carry: RemoteFormCarry = { restored: 0, dropped: [] }

    function snapshot(form: FormRecord): RemoteFormState | undefined {
        const { props } = form
        if (!props) return undefined
        const fields = [...form.fields.values()]
        const dirty =
            !sameValues(form.draft, props.values) ||
            fields.some(({ rule }) => rule.kind === 'number' && rule.unreadable)
        const valid = fields.every(({ name, rule }) =>
            isRemoteFieldValid(rule, readRemoteFormValue(form.draft, name)),
        )
        return {
            ...props,
            draft: form.draft,
            resetCount: form.resetCount,
            dirty,
            valid,
            awaiting: form.awaiting,
            canSubmit:
                props.submittable &&
                dirty &&
                valid &&
                !props.readonly &&
                !props.pending &&
                !props.conflict &&
                !form.awaiting,
        }
    }

    function notifyListeners() {
        for (const listener of listeners) listener()
    }

    function changed(form: FormRecord) {
        form.snapshot = snapshot(form)
        notifyListeners()
    }

    function settle(form: FormRecord) {
        form.awaiting = false
        clearTimeout(form.timer)
        form.timer = undefined
    }

    function resetDraft(form: FormRecord, values: RemoteFormValues) {
        form.draft = values
        form.draftKinds.clear()
        form.resetCount += 1
        // The numeric fields will clear their local text on the next render.
        for (const field of form.fields.values()) {
            if (field.rule.kind === 'number' && field.rule.unreadable)
                field.rule = { ...field.rule, unreadable: false }
        }
    }

    // The form and its fields can mount in either order.
    function ensure(id: string) {
        const existing = forms.get(id)
        if (existing) return existing
        const form: FormRecord = {
            props: undefined,
            draft: {},
            draftKinds: new Map(),
            resetCount: 0,
            scope: '',
            attachments: 0,
            fields: new Map(),
            handlers: undefined,
            awaiting: false,
            timer: undefined,
            snapshot: undefined,
        }
        forms.set(id, form)
        return form
    }

    function release(id: string, form: FormRecord) {
        if (form.attachments > 0 || form.fields.size > 0 || forms.get(id) !== form) return
        settle(form)
        forms.delete(id)
        notifyListeners()
    }

    function notifyChange(form: FormRecord) {
        const state = form.snapshot
        if (state) form.handlers?.change(state.draft, state.dirty, state.valid)
    }

    function restoreCarried(id: string, form: FormRecord) {
        const { props } = form
        const pending = carried.get(id)
        if (!props || form.attachments === 0 || !pending) return false

        // An empty set records a mounted name with no writable fields.
        const writableKindsByName = new Map<string, Set<RemoteFieldKind>>()
        for (const { name, rule, writable } of form.fields.values()) {
            const kinds = writableKindsByName.get(name) ?? new Set<RemoteFieldKind>()
            if (writable) kinds.add(rule.kind)
            writableKindsByName.set(name, kinds)
        }
        const restored = { ...form.draft }
        const dropped: string[] = []
        for (const [name, { value, kind }] of pending) {
            const declared = Object.hasOwn(props.values, name)
            const kinds = writableKindsByName.get(name)
            // A later remote mutation may draw a field for this saved value.
            if (!props.readonly && declared && !kinds) continue
            pending.delete(name)
            if (props.readonly || !declared || !kinds?.has(kind)) {
                dropped.push(name)
                continue
            }
            restoredForms.add(id)
            restored[name] = value
            form.draftKinds.set(name, kind)
        }
        if (pending.size === 0) carried.delete(id)
        if (restoredForms.size !== carry.restored || dropped.length > 0) {
            carry = {
                restored: restoredForms.size,
                dropped: [...carry.dropped, ...dropped],
            }
        }
        if (sameValues(form.draft, restored)) return false
        form.draft = restored
        return true
    }

    function reconcileCarried(id: string, form: FormRecord) {
        const previousCarry = carry
        if (restoreCarried(id, form)) {
            changed(form)
            notifyChange(form)
        } else if (carry !== previousCarry) notifyListeners()
    }

    return {
        subscribe(listener: () => void) {
            listeners.add(listener)
            return () => {
                listeners.delete(listener)
            }
        },

        get: (id: string) => forms.get(id)?.snapshot,

        /** A drawn form joins the store; the returned function leaves it again. */
        attach(id: string, scope: string) {
            const form = ensure(id)
            form.attachments += 1
            form.scope = scope
            // A form that attaches again keeps its draft; only a released record is forgotten.
            return () => {
                form.attachments -= 1
                release(id, form)
            }
        },

        /** The form's latest properties and event handlers from the app. */
        sync(id: string, props: RemoteFormProps, handlers: RemoteFormHandlers) {
            const form = forms.get(id)
            if (!form || form.attachments === 0) return
            form.handlers = handlers
            const previous = form.props
            if (
                previous &&
                previous.version === props.version &&
                previous.values === props.values &&
                previous.readonly === props.readonly &&
                previous.pending === props.pending &&
                previous.conflict === props.conflict &&
                previous.submittable === props.submittable
            ) {
                reconcileCarried(id, form)
                return
            }
            // Any update of the form answers a submit that is still awaited.
            settle(form)
            if (!previous || previous.version !== props.version) {
                resetDraft(form, props.values)
            } else if (!sameValues(previous.values, props.values)) {
                // Fields the user left untouched follow the new saved values.
                const rebased: Record<string, RemoteFormValue> = { ...props.values }
                for (const [name, value] of Object.entries(form.draft))
                    if (!Object.is(value, readRemoteFormValue(previous.values, name)))
                        rebased[name] = value
                form.draft = rebased
            }
            form.props = props
            const restored = restoreCarried(id, form)
            changed(form)
            if (restored) notifyChange(form)
        },

        registerField(
            id: string,
            node: string,
            name: string,
            rule: RemoteFieldRule,
            writable: boolean,
        ) {
            const form = ensure(id)
            const field = { name, rule, writable }
            form.fields.set(node, field)
            const restored = restoreCarried(id, form)
            changed(form)
            if (restored) notifyChange(form)
            return () => {
                if (form.fields.get(node) !== field) return
                form.fields.delete(node)
                changed(form)
                release(id, form)
            }
        },

        setValue(id: string, name: string, value: RemoteFormValue, kind: RemoteFieldKind) {
            const form = forms.get(id)
            if (!form?.props || Object.is(readRemoteFormValue(form.draft, name), value)) return
            form.draft = { ...form.draft, [name]: value }
            form.draftKinds.set(name, kind)
            changed(form)
            notifyChange(form)
        },

        discard(id: string) {
            const form = forms.get(id)
            carried.delete(id)
            if (!form?.props) return
            const previous = form.snapshot
            resetDraft(form, form.props.values)
            changed(form)
            if (
                previous?.draft !== form.draft ||
                previous?.dirty ||
                previous?.valid !== form.snapshot?.valid
            )
                notifyChange(form)
        },

        /** Sends the draft to the app when the form may be saved; reports whether it did. */
        submit(id: string) {
            const form = forms.get(id)
            const state = form?.snapshot
            if (!form || !state?.canSubmit) return false
            form.awaiting = true
            form.timer = setTimeout(() => {
                settle(form)
                changed(form)
            }, awaitingTimeoutMs)
            changed(form)
            form.handlers?.submit(state.draft, state.version)
            return true
        },

        /** Changed field values for the next generation. Incomplete numeric text stays local. */
        unsavedDrafts(): RemoteFormDrafts {
            const drafts = new Map<string, CarriedFields>()
            for (const [id, form] of forms) {
                const { props } = form
                if (!props) continue
                const changedFields = new Map<string, CarriedField>()
                for (const [name, kind] of form.draftKinds) {
                    const value = readRemoteFormValue(form.draft, name)
                    if (
                        value !== undefined &&
                        !Object.is(value, readRemoteFormValue(props.values, name))
                    )
                        changedFields.set(name, { value, kind })
                }
                if (changedFields.size > 0) drafts.set(id, Object.fromEntries(changedFields))
            }
            // Fields still waiting to register travel on with any active edits of the same form.
            for (const [id, values] of carried) {
                drafts.set(id, { ...Object.fromEntries(values), ...drafts.get(id) })
            }
            return drafts
        },

        /** Takes the previous generation's drafts for fields already drawn or arriving later. */
        carry(drafts: RemoteFormDrafts) {
            carried = new Map(
                Array.from(drafts, ([id, fields]) => [id, new Map(Object.entries(fields))]),
            )
            for (const id of carried.keys()) {
                const form = forms.get(id)
                if (form) reconcileCarried(id, form)
            }
        },

        /** What the carried drafts became so far. */
        carryResult: () => carry,

        /** Whether a form in this dialog scope holds unsaved or unanswered changes. */
        blocksClose(scope: string) {
            for (const form of forms.values()) {
                const state = form.snapshot
                if (
                    form.scope === scope &&
                    state &&
                    (state.dirty || state.pending || state.awaiting)
                )
                    return true
            }
            return false
        },
    }
}
