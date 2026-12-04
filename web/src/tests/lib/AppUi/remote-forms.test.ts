import { describe, expect, mock, test } from 'bun:test'

import {
    createRemoteFormStore,
    isRemoteFieldValid,
    type RemoteFieldRule,
    type RemoteFormProps,
} from '@/lib/AppUi/remote-forms.ts'

const saved: RemoteFormProps = {
    values: { interval: 60, domain: 'app.example.com', enabled: true },
    version: 'v1',
    readonly: false,
    pending: false,
    conflict: false,
    submittable: true,
}
const intervalRule: RemoteFieldRule = {
    kind: 'number',
    required: true,
    min: 30,
    max: 3600,
    step: 30,
    unreadable: false,
}

function form() {
    const store = createRemoteFormStore({ awaitingTimeoutMs: 20 })
    const submit = mock(() => {})
    const change = mock(() => {})
    const detach = store.attach('policy', 'dialog')
    store.registerField('policy', '7', 'interval', intervalRule, true)
    store.sync('policy', saved, { submit, change })
    return { store, submit, change, detach }
}

describe('remote field checks', () => {
    test.each([
        [{ kind: 'text', required: true }, '', false],
        [{ kind: 'text', required: false }, undefined, true],
        [{ kind: 'text', required: false, minLength: 3 }, 'ab', false],
        [{ kind: 'text', required: false, maxLength: 3 }, 'abcd', false],
        [{ kind: 'text', required: true, format: 'email' }, 'ops@example.com', true],
        [{ kind: 'text', required: true, format: 'email' }, 'ops example.com', false],
        [{ kind: 'text', required: true, format: 'url' }, 'https://example.com/health', true],
        [{ kind: 'text', required: true, format: 'url' }, 'javascript:alert(1)', false],
        [{ kind: 'text', required: true }, 5, false],
        [intervalRule, 90, true],
        [intervalRule, 45, false],
        [intervalRule, 10, false],
        [intervalRule, 7200, false],
        [intervalRule, null, false],
        [{ ...intervalRule, required: false }, null, true],
        [{ ...intervalRule, unreadable: true }, 90, false],
        [{ kind: 'number', required: false, step: 0.1, unreadable: false }, 0.3, true],
        [{ kind: 'toggle' }, true, true],
        [{ kind: 'toggle' }, 'yes', false],
        [{ kind: 'select', required: true, options: ['a', 'b'] }, 'b', true],
        [{ kind: 'select', required: true, options: ['a', 'b'] }, 'c', false],
        [{ kind: 'select', required: true, options: ['a', 'b'] }, null, false],
        [{ kind: 'select', required: false, options: ['a', 'b'] }, null, true],
    ] as const)('checks %o with %p as %p', (rule, value, valid) => {
        expect(isRemoteFieldValid(rule, value)).toBe(valid)
    })
})

describe('remote form drafts', () => {
    test('checks missing field names as absent and keeps their own submitted values', () => {
        const { store, submit, change } = form()
        const rule = { kind: 'text', required: false } as const
        store.registerField('policy', '8', 'toString', rule, true)
        store.registerField('policy', '9', 'constructor', rule, true)
        expect(store.get('policy')?.valid).toBe(true)

        store.setValue('policy', 'toString', 'Display name', 'text')
        store.sync(
            'policy',
            { ...saved, values: { ...saved.values, constructor: 'Builder' } },
            { submit, change },
        )
        expect(store.submit('policy')).toBe(true)
        expect(submit).toHaveBeenLastCalledWith(
            { ...saved.values, toString: 'Display name', constructor: 'Builder' },
            'v1',
        )
        store.sync('policy', { ...saved, version: 'v2' }, { submit, change })
    })

    test('starts clean, tracks the draft and tells the app about changes', () => {
        const { store, change } = form()
        expect(store.get('policy')).toMatchObject({
            draft: saved.values,
            dirty: false,
            valid: true,
            canSubmit: false,
        })

        store.setValue('policy', 'interval', 120, 'number')
        expect(store.get('policy')).toMatchObject({ dirty: true, valid: true, canSubmit: true })
        expect(change).toHaveBeenLastCalledWith({ ...saved.values, interval: 120 }, true, true)

        store.setValue('policy', 'interval', 45, 'number')
        expect(store.get('policy')).toMatchObject({ dirty: true, valid: false, canSubmit: false })

        store.discard('policy')
        expect(store.get('policy')).toMatchObject({ draft: saved.values, dirty: false })
        expect(change).toHaveBeenLastCalledWith(saved.values, false, true)
    })

    test('submits once until the app answers, and a new version resets the draft', async () => {
        const { store, submit } = form()
        store.setValue('policy', 'interval', 120, 'number')
        expect(store.submit('policy')).toBe(true)
        expect(submit).toHaveBeenCalledWith({ ...saved.values, interval: 120 }, 'v1')
        expect(store.get('policy')).toMatchObject({ awaiting: true, canSubmit: false })
        expect(store.submit('policy')).toBe(false)
        expect(store.blocksClose('dialog')).toBe(true)

        store.sync('policy', { ...saved, pending: true }, { submit, change: () => {} })
        expect(store.get('policy')).toMatchObject({ awaiting: false, canSubmit: false })

        store.sync(
            'policy',
            { ...saved, values: { ...saved.values, interval: 120 }, version: 'v2' },
            { submit, change: () => {} },
        )
        expect(store.get('policy')).toMatchObject({ dirty: false, version: 'v2' })
        expect(store.blocksClose('dialog')).toBe(false)

        // A submit the app never answers unblocks saving again.
        store.setValue('policy', 'interval', 150, 'number')
        expect(store.submit('policy')).toBe(true)
        await Bun.sleep(40)
        expect(store.get('policy')).toMatchObject({ awaiting: false, canSubmit: true })
    })

    test('keeps edited fields when the same version brings new values', () => {
        const { store, submit } = form()
        store.setValue('policy', 'interval', 120, 'number')
        store.sync(
            'policy',
            { ...saved, values: { ...saved.values, interval: 90, domain: 'www.example.com' } },
            { submit, change: () => {} },
        )
        expect(store.get('policy')?.draft).toEqual({
            interval: 120,
            domain: 'www.example.com',
            enabled: true,
        })
    })

    test('guards an incomplete numeric edit without carrying it to the next generation', () => {
        const { store, change } = form()
        store.registerField('policy', '7', 'interval', { ...intervalRule, unreadable: true }, true)
        expect(store.get('policy')).toMatchObject({
            draft: saved.values,
            dirty: true,
            valid: false,
            canSubmit: false,
        })
        expect(store.blocksClose('dialog')).toBe(true)
        expect(store.unsavedDrafts().size).toBe(0)

        store.discard('policy')
        expect(store.get('policy')).toMatchObject({
            draft: saved.values,
            dirty: false,
            valid: true,
        })
        expect(store.blocksClose('dialog')).toBe(false)
        expect(change).toHaveBeenLastCalledWith(saved.values, false, true)
    })

    test('never saves read-only, pending, conflicting or unheard forms', () => {
        for (const props of [
            { readonly: true },
            { pending: true },
            { conflict: true },
            { submittable: false },
        ]) {
            const { store, submit } = form()
            store.sync('policy', { ...saved, ...props }, { submit, change: () => {} })
            store.setValue('policy', 'interval', 120, 'number')
            expect(store.submit('policy')).toBe(false)
            expect(submit).not.toHaveBeenCalled()
        }
    })

    test('lets fields register before their form and forgets a form nothing uses', () => {
        const store = createRemoteFormStore()
        const unregister = store.registerField('later', '3', 'interval', intervalRule, true)
        expect(store.get('later')).toBeUndefined()
        const detach = store.attach('later', '')
        store.sync('later', { ...saved, values: {} }, { submit: () => {}, change: () => {} })
        expect(store.get('later')).toMatchObject({ valid: false })

        // A field still holds the record; the last one to leave releases it.
        detach()
        expect(store.get('later')).toMatchObject({ valid: false })
        unregister()
        expect(store.get('later')).toBeUndefined()
        const again = store.attach('later', '')
        store.sync('later', { ...saved, values: {} }, { submit: () => {}, change: () => {} })
        // The earlier field is gone, so nothing blocks the new form.
        expect(store.get('later')).toMatchObject({ valid: true })
        again()
    })

    test('scopes the close guard to the dialog of each form', () => {
        const { store } = form()
        const other = store.attach('other', '')
        store.sync('other', saved, { submit: () => {}, change: () => {} })
        store.setValue('other', 'interval', 120, 'number')
        expect(store.blocksClose('dialog')).toBe(false)
        expect(store.blocksClose('')).toBe(true)
        other()
    })
})

describe('drafts carried across app generations', () => {
    test('only changed fields travel, and they return when the same form arrives again', () => {
        const old = form()
        old.store.setValue('policy', 'interval', 120, 'number')
        old.store.setValue('policy', 'domain', 'www.example.com', 'text')
        const drafts = old.store.unsavedDrafts()
        expect(Object.fromEntries(drafts)).toEqual({
            policy: {
                interval: { value: 120, kind: 'number' },
                domain: { value: 'www.example.com', kind: 'text' },
            },
        })

        // The new generation's form has the interval but no domain field anymore.
        const next = createRemoteFormStore()
        next.carry(drafts)
        const change = mock(() => {})
        next.attach('policy', 'dialog')
        next.registerField('policy', '7', 'interval', intervalRule, true)
        next.sync(
            'policy',
            { ...saved, values: { interval: 60, enabled: true }, version: 'v2' },
            { submit: () => {}, change },
        )
        const state = next.get('policy')
        expect(state?.draft).toEqual({ interval: 120, enabled: true })
        expect(state?.dirty).toBe(true)
        // The app hears about the restored draft, so its own save state follows.
        expect(change).toHaveBeenCalledWith({ interval: 120, enabled: true }, true, true)
        expect(next.carryResult()).toEqual({ restored: 1, dropped: ['domain'] })

        // A later update of the same form follows the usual rules again.
        next.sync(
            'policy',
            { ...saved, values: { interval: 90, enabled: true }, version: 'v3' },
            { submit: () => {}, change },
        )
        expect(next.get('policy')?.draft).toEqual({ interval: 90, enabled: true })
        expect(next.unsavedDrafts().size).toBe(0)
    })

    test('restores declared fields that register in later batches and counts the form once', () => {
        const store = createRemoteFormStore()
        const change = mock(() => {})
        const submit = mock(() => {})
        const drafts = new Map([
            [
                'policy',
                {
                    interval: { value: 120, kind: 'number' },
                    domain: { value: 'www.example.com', kind: 'text' },
                    enabled: { value: false, kind: 'toggle' },
                    removed: { value: 'gone', kind: 'text' },
                },
            ],
        ] as const)
        store.carry(drafts)
        store.attach('policy', 'dialog')
        store.sync('policy', { ...saved, pending: true }, { submit, change })

        expect(store.carryResult()).toEqual({ restored: 0, dropped: ['removed'] })
        expect(store.get('policy')?.draft).toEqual(saved.values)
        expect(change).not.toHaveBeenCalled()

        store.registerField('policy', '7', 'interval', intervalRule, true)
        expect(store.carryResult()).toEqual({ restored: 1, dropped: ['removed'] })
        expect(store.unsavedDrafts().get('policy')).toEqual({
            interval: { value: 120, kind: 'number' },
            domain: { value: 'www.example.com', kind: 'text' },
            enabled: { value: false, kind: 'toggle' },
        })
        expect(change).toHaveBeenLastCalledWith({ ...saved.values, interval: 120 }, true, true)
        expect(store.submit('policy')).toBe(false)
        expect(submit).not.toHaveBeenCalled()

        store.registerField('policy', '8', 'domain', { kind: 'text', required: true }, true)
        store.registerField('policy', '9', 'enabled', { kind: 'toggle' }, false)
        expect(store.carryResult()).toEqual({ restored: 1, dropped: ['removed', 'enabled'] })
        expect(change).toHaveBeenCalledTimes(2)
        expect(change).toHaveBeenLastCalledWith(
            { ...saved.values, interval: 120, domain: 'www.example.com' },
            true,
            true,
        )
        expect(store.get('policy')).toMatchObject({ pending: true, canSubmit: false })
    })

    test.each(['readonly form', 'readonly field', 'changed field type'] as const)(
        'drops carried fields for a %s and notifies the notice without emitting a change',
        (scenario) => {
            const store = createRemoteFormStore()
            const change = mock(() => {})
            store.attach('policy', 'dialog')
            const rule: RemoteFieldRule =
                scenario === 'changed field type'
                    ? {
                          kind: 'select',
                          required: true,
                          options: ['app.example.com', 'www.example.com'],
                      }
                    : { kind: 'text', required: true }
            store.registerField('policy', '7', 'domain', rule, scenario !== 'readonly field')
            store.sync(
                'policy',
                { ...saved, readonly: scenario === 'readonly form' },
                { submit: () => {}, change },
            )
            const listener = mock(() => store.carryResult())
            const unsubscribe = store.subscribe(listener)
            store.carry(
                new Map([['policy', { domain: { value: 'www.example.com', kind: 'text' } }]]),
            )

            expect(store.get('policy')).toMatchObject({ draft: saved.values, dirty: false })
            expect(change).not.toHaveBeenCalled()
            expect(listener).toHaveBeenCalledTimes(1)
            expect(listener.mock.results[0]?.value).toEqual({ restored: 0, dropped: ['domain'] })
            expect(store.unsavedDrafts().size).toBe(0)
            unsubscribe()
        },
    )

    test('keeps the active form revision and outstanding submit while restoring a draft', () => {
        const { store, submit, change } = form()
        store.setValue('policy', 'domain', 'www.example.com', 'text')
        expect(store.submit('policy')).toBe(true)
        store.carry(new Map([['policy', { interval: { value: 45, kind: 'number' } }]]))

        const draft = { ...saved.values, domain: 'www.example.com', interval: 45 }
        expect(store.get('policy')).toMatchObject({
            draft,
            version: 'v1',
            awaiting: true,
            dirty: true,
            valid: false,
            canSubmit: false,
        })
        expect(change).toHaveBeenLastCalledWith(draft, true, false)
        expect(store.carryResult()).toEqual({ restored: 1, dropped: [] })
        store.sync('policy', { ...saved, version: 'v2' }, { submit, change })
        expect(store.get('policy')).toMatchObject({ draft: saved.values, awaiting: false })
        expect(store.unsavedDrafts().size).toBe(0)
    })

    test('a clean form carries nothing, and drafts whose form never came travel on', () => {
        const clean = form()
        expect(clean.store.unsavedDrafts().size).toBe(0)

        const waiting = createRemoteFormStore()
        const drafts = new Map([['other', { note: { value: 'kept', kind: 'text' } }]] as const)
        waiting.carry(drafts)
        expect(waiting.unsavedDrafts()).toEqual(drafts)
        expect(waiting.carryResult()).toEqual({ restored: 0, dropped: [] })
    })
})

describe('the draft handoff of one frame', () => {
    test('passes drafts once, and only to a view of the same session, app, slot and host', async () => {
        const { draftHandoff } = await import('@/features/AppUi/appDraftHandoffContext.ts')
        const kept = { current: null }
        const drafts = new Map([['policy', { interval: { value: 120, kind: 'number' } }]] as const)
        const hostA = draftHandoff('["session",1,"proxyHostTab","a"]', kept)
        hostA.keep(drafts)
        expect(hostA.take()).toBe(drafts)
        expect(hostA.take()).toBeUndefined()

        hostA.keep(drafts)
        // Another host, or a new session, never sees them; they are gone after the attempt.
        expect(draftHandoff('["session",1,"proxyHostTab","b"]', kept).take()).toBeUndefined()
        expect(hostA.take()).toBeUndefined()

        hostA.keep(new Map())
        expect(kept.current).toBeNull()
    })
})
