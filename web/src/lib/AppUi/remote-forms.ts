/*
 * The drafts of the forms a remotely rendered app draws. The app sends saved values with a version;
 * the platform holds what the user types, knows whether it is dirty and valid, and tells the app
 * through events. A new version resets the draft; the same version with new values keeps the
 * fields the user changed.
 */

export type RemoteFormValue = string | number | boolean | null
export type RemoteFormValues = Readonly<Record<string, RemoteFormValue>>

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
    readonly dirty: boolean
    readonly valid: boolean
    /** A submit was sent and the app has not answered with a form update yet. */
    readonly awaiting: boolean
    readonly canSubmit: boolean
}

/** Fields the user changed but did not save, per form ID, carried to a new app generation. */
export type RemoteFormDrafts = ReadonlyMap<string, RemoteFormValues>

/** What the drafts carried from the previous app generation became in this one. */
export type RemoteFormCarry = {
    /** Forms whose carried changes were set again. */
    readonly restored: number
    /** Changed fields the new generation's forms no longer have. */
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
    for (const key of keys) if (!Object.is(left[key], right[key])) return false
    return true
}

type FormRecord = {
    props: RemoteFormProps | undefined
    draft: RemoteFormValues
    scope: string
    attachments: number
    fields: Map<string, { readonly name: string; readonly rule: RemoteFieldRule }>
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
    // Drafts of the previous app generation, waiting for their form to arrive.
    let carried = new Map<string, RemoteFormValues>()
    let carry: RemoteFormCarry = { restored: 0, dropped: [] }

    function snapshot(form: FormRecord): RemoteFormState | undefined {
        const { props } = form
        if (!props) return undefined
        const dirty = !sameValues(form.draft, props.values)
        const valid = [...form.fields.values()].every(({ name, rule }) =>
            isRemoteFieldValid(rule, form.draft[name]),
        )
        return {
            ...props,
            draft: form.draft,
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

    function changed(form: FormRecord) {
        form.snapshot = snapshot(form)
        for (const listener of listeners) listener()
    }

    function settle(form: FormRecord) {
        form.awaiting = false
        clearTimeout(form.timer)
        form.timer = undefined
    }

    // Fields mount before their form, so either may create the record.
    function ensure(id: string) {
        const existing = forms.get(id)
        if (existing) return existing
        const form: FormRecord = {
            props: undefined,
            draft: {},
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
        for (const listener of listeners) listener()
    }

    function notifyChange(form: FormRecord) {
        const state = form.snapshot
        if (state) form.handlers?.change(state.draft, state.dirty, state.valid)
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
            )
                return
            // Any update of the form answers a submit that is still awaited.
            settle(form)
            const pending = previous ? undefined : carried.get(id)
            if (pending) {
                // The user's unsaved changes from the previous generation return on the fields
                // the new one still has; the rest is reported, never sent.
                carried.delete(id)
                const restored: Record<string, RemoteFormValue> = { ...props.values }
                const dropped: string[] = []
                for (const [name, value] of Object.entries(pending)) {
                    if (Object.hasOwn(props.values, name)) restored[name] = value
                    else dropped.push(name)
                }
                form.draft = restored
                carry = {
                    restored:
                        carry.restored + (dropped.length < Object.keys(pending).length ? 1 : 0),
                    dropped: [...carry.dropped, ...dropped],
                }
                form.props = props
                changed(form)
                notifyChange(form)
                return
            }
            if (!previous || previous.version !== props.version) form.draft = props.values
            else if (!sameValues(previous.values, props.values)) {
                // Fields the user left untouched follow the new saved values.
                const rebased: Record<string, RemoteFormValue> = { ...props.values }
                for (const [name, value] of Object.entries(form.draft))
                    if (!Object.is(value, previous.values[name])) rebased[name] = value
                form.draft = rebased
            }
            form.props = props
            changed(form)
        },

        registerField(id: string, node: string, name: string, rule: RemoteFieldRule) {
            const form = ensure(id)
            form.fields.set(node, { name, rule })
            changed(form)
            return () => {
                if (form.fields.get(node)?.rule !== rule) return
                form.fields.delete(node)
                changed(form)
                release(id, form)
            }
        },

        setValue(id: string, name: string, value: RemoteFormValue) {
            const form = forms.get(id)
            if (!form?.props || Object.is(form.draft[name], value)) return
            form.draft = { ...form.draft, [name]: value }
            changed(form)
            notifyChange(form)
        },

        discard(id: string) {
            const form = forms.get(id)
            if (!form?.props || form.draft === form.props.values) return
            form.draft = form.props.values
            changed(form)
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

        /** The fields the user changed and did not save, per form, for the next generation. */
        unsavedDrafts(): RemoteFormDrafts {
            const drafts = new Map<string, RemoteFormValues>()
            for (const [id, form] of forms) {
                const { props } = form
                if (!props) continue
                const changedFields = Object.entries(form.draft).filter(
                    ([name, value]) => !Object.is(value, props.values[name]),
                )
                if (changedFields.length > 0) drafts.set(id, Object.fromEntries(changedFields))
            }
            // Drafts that never found their form in this generation travel on unchanged.
            for (const [id, values] of carried) if (!drafts.has(id)) drafts.set(id, values)
            return drafts
        },

        /** Takes the previous generation's unsaved drafts; each returns when its form arrives. */
        carry(drafts: RemoteFormDrafts) {
            carried = new Map(drafts)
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
