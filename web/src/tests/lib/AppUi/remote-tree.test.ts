import { describe, expect, mock, test } from 'bun:test'

import {
    applyRemoteUiBatch,
    createRemoteUiStore,
    emptyRemoteUiTree,
    type RemoteUiTree,
} from '@/lib/AppUi/remote-tree.ts'

type Node = Record<string, unknown>

const element = (id: string, name: string, extra: Node = {}): Node => ({
    id,
    type: 1,
    element: name,
    children: [],
    ...extra,
})
const text = (id: string, data: string): Node => ({ id, type: 3, data })
const comment = (id: string): Node => ({ id, type: 8, data: '' })
const insert = (parent: string, node: Node, index = 0) => [0, parent, node, index]

/** Stacks nested `depth` levels deep, IDs 1 to depth from the outside in. */
function nested(depth: number): Node {
    let node = element(String(depth), 'ui-stack')
    for (let level = depth - 1; level >= 1; level -= 1)
        node = element(String(level), 'ui-stack', { children: [node] })
    return node
}

function apply(tree: RemoteUiTree, records: unknown[]) {
    const next = applyRemoteUiBatch(tree, records)
    if (!next) throw new Error('The batch was rejected.')
    return next
}

// ~ > 1 stack > [2 page header > 3 button (actions slot), 4 comment, 5 text > 6 "Hello"]
const base = apply(emptyRemoteUiTree, [
    insert(
        '~',
        element('1', 'ui-stack', {
            children: [
                element('2', 'ui-page-header', {
                    properties: { heading: 'Overview' },
                    children: [
                        element('3', 'ui-button', {
                            properties: { label: 'Refresh' },
                            attributes: { slot: 'actions' },
                            eventListeners: { press: true },
                        }),
                    ],
                }),
                comment('4'),
                element('5', 'ui-text', { children: [text('6', 'Hello')] }),
            ],
        }),
    ),
])

describe('remote UI tree', () => {
    test('applies a first tree with its comments, slots and listeners', () => {
        expect(base.revision).toBe(1)
        expect(base.entries.get('~')).toMatchObject({ children: [{ id: '1' }] })
        expect(base.entries.get('1')).toMatchObject({
            element: 'ui-stack',
            properties: {},
            children: [{ id: '2' }, { id: '4' }, { id: '5' }],
        })
        expect(base.entries.get('2')).toMatchObject({ children: [{ id: '3', slot: 'actions' }] })
        expect(base.entries.get('3')).toMatchObject({ slot: 'actions', listeners: ['press'] })
        expect(base.entries.get('4')).toEqual({ type: 'comment', id: '4', data: '' })
        expect(base.entries.get('6')).toEqual({ type: 'text', id: '6', data: 'Hello' })
        expect(base.parents.get('6')).toBe('5')
    })

    test.each([
        ['an unknown element', [insert('1', element('9', 'ui-iframe'))]],
        ['text at the root', [insert('~', text('9', 'Loose'))]],
        [
            'an element its parent does not accept',
            [
                insert(
                    '5',
                    element('9', 'ui-badge', { properties: { tone: 'positive', label: 'Up' } }),
                ),
            ],
        ],
        [
            'an undeclared slot',
            [
                insert(
                    '1',
                    element('9', 'ui-button', {
                        properties: { label: 'Save' },
                        attributes: { slot: 'footer' },
                    }),
                ),
            ],
        ],
        [
            'a missing property',
            [insert('1', element('9', 'ui-badge', { properties: { tone: 'positive' } }))],
        ],
        [
            'an event the element never sends',
            [
                insert(
                    '1',
                    element('9', 'ui-badge', {
                        properties: { tone: 'positive', label: 'Up' },
                        eventListeners: { press: true },
                    }),
                ),
            ],
        ],
        ['a duplicate node', [insert('1', element('2', 'ui-stack'))]],
        ['the root ID as a node', [insert('1', element('~', 'ui-stack'))]],
        ['an insert past the end', [insert('1', element('9', 'ui-stack'), 4)]],
        ['a remove past the end', [[1, '1', 3]]],
        ['children on a text node', [insert('6', text('9', 'Nested'))]],
        ['text on an element', [[2, '1', 'Text']]],
        ['an unknown node', [[2, '99', 'Text']]],
        ['an update of the root', [[3, '~', 'gap', 'sm']]],
        ['an unknown property', [[3, '1', 'style', 'color: red']]],
        ['a required property cleared', [[3, '3', 'label', null]]],
        ['an undeclared slot attribute', [[3, '3', 'slot', 'footer', 2]]],
        ['an attribute other than slot', [[3, '3', 'class', 'wide', 2]]],
        ['a listener for an unknown event', [[3, '3', 'select', true, 3]]],
        ['a listener flag other than true or null', [[3, '3', 'press', false, 3]]],
        ['an unknown record', [[4, '1']]],
    ])('rejects the whole batch for %s', (_name, records) => {
        // A valid record first: a rejected batch must not keep any of its changes.
        expect(applyRemoteUiBatch(base, [[2, '6', 'Changed'], ...records])).toBeUndefined()
        expect(base.entries.get('6')).toEqual({ type: 'text', id: '6', data: 'Hello' })
    })

    test('rejects empty and oversized batches', () => {
        expect(applyRemoteUiBatch(base, [])).toBeUndefined()
        expect(
            applyRemoteUiBatch(
                base,
                Array.from({ length: 1001 }, () => [2, '6', 'x']),
            ),
        ).toBe(undefined)
    })

    test('replaces only the entries a batch changes', () => {
        const next = apply(base, [[3, '3', 'label', 'Reload']])
        expect(next.revision).toBe(2)
        expect(next.entries.get('3')).toMatchObject({ properties: { label: 'Reload' } })
        expect(base.entries.get('3')).toMatchObject({ properties: { label: 'Refresh' } })
        for (const id of ['~', '1', '2', '4', '5', '6'])
            expect(next.entries.get(id)).toBe(base.entries.get(id))

        const inserted = apply(base, [insert('1', element('9', 'ui-stack'), 3)])
        expect(inserted.entries.get('1')).not.toBe(base.entries.get('1'))
        expect(inserted.entries.get('2')).toBe(base.entries.get('2'))
        expect(base.entries.get('1')).toMatchObject({ children: { length: 3 } })
    })

    test('clears a property with null unless the element accepts null for it', () => {
        const withIcon = apply(base, [[3, '3', 'icon', 'settings']])
        expect(withIcon.entries.get('3')).toMatchObject({ properties: { icon: 'settings' } })
        const cleared = apply(withIcon, [[3, '3', 'icon', null]])
        expect(cleared.entries.get('3')).toMatchObject({ properties: { label: 'Refresh' } })
        expect(cleared.entries.get('3')).not.toHaveProperty('properties.icon')

        const field = apply(base, [
            insert(
                '1',
                element('9', 'ui-number-field', {
                    properties: { name: 'interval', label: 'Interval', value: 60 },
                }),
            ),
            [3, '9', 'value', null],
        ])
        expect(field.entries.get('9')).toMatchObject({ properties: { value: null } })
    })

    test('moves a child between slots and gives its parent the new place', () => {
        const dialog = apply(emptyRemoteUiTree, [
            insert(
                '~',
                element('1', 'ui-dialog', {
                    properties: { heading: 'Edit' },
                    children: [
                        element('2', 'ui-button', {
                            properties: { label: 'Close' },
                            attributes: { slot: 'footer' },
                        }),
                    ],
                }),
            ),
        ])
        const moved = apply(dialog, [[3, '2', 'slot', null, 2]])
        expect(moved.entries.get('2')).toMatchObject({ slot: undefined })
        expect(moved.entries.get('1')).toMatchObject({ children: [{ id: '2', slot: undefined }] })
        expect(dialog.entries.get('1')).toMatchObject({ children: [{ id: '2', slot: 'footer' }] })

        // The page header takes buttons only in its actions slot.
        expect(applyRemoteUiBatch(base, [[3, '3', 'slot', null, 2]])).toBeUndefined()
    })

    test('adds and removes listeners in catalog order', () => {
        const removed = apply(base, [[3, '3', 'press', null, 3]])
        expect(removed.entries.get('3')).toMatchObject({ listeners: [] })
        const added = apply(removed, [[3, '3', 'press', true, 3]])
        expect(added.entries.get('3')).toMatchObject({ listeners: ['press'] })
    })

    test('removes whole subtrees and keeps comment indexes aligned', () => {
        const withoutComment = apply(base, [[1, '1', 1]])
        expect(withoutComment.entries.get('1')).toMatchObject({
            children: [{ id: '2' }, { id: '5' }],
        })
        expect(withoutComment.entries.has('4')).toBe(false)

        const empty = apply(base, [[1, '~', 0]])
        expect([...empty.entries.keys()]).toEqual(['~'])
        expect(empty.parents.size).toBe(0)
    })

    test('enforces the depth and node limits', () => {
        expect(applyRemoteUiBatch(emptyRemoteUiTree, [insert('~', nested(32))])).toBeDefined()
        expect(applyRemoteUiBatch(emptyRemoteUiTree, [insert('~', nested(33))])).toBeUndefined()

        const wide = (count: number) =>
            element('1', 'ui-stack', {
                children: Array.from({ length: count - 1 }, (_, index) =>
                    text(String(index + 2), 'x'),
                ),
            })
        const full = applyRemoteUiBatch(emptyRemoteUiTree, [insert('~', wide(5_000))])
        expect(full).toBeDefined()
        expect(
            applyRemoteUiBatch(full ?? emptyRemoteUiTree, [insert('1', text('9999', 'x'))]),
        ).toBe(undefined)
    })
})

describe('remote UI store', () => {
    test('notifies subscribers of accepted batches only', () => {
        const store = createRemoteUiStore()
        const listener = mock(() => {})
        const unsubscribe = store.subscribe(listener)
        expect(store.revision()).toBe(0)

        expect(store.apply([insert('~', element('1', 'ui-stack'))])).toBe(true)
        expect(listener).toHaveBeenCalledTimes(1)
        expect(store.revision()).toBe(1)
        const stack = store.get('1')

        expect(store.apply([insert('~', text('2', 'Loose'))])).toBe(false)
        expect(listener).toHaveBeenCalledTimes(1)
        expect(store.get('1')).toBe(stack)

        unsubscribe()
        expect(store.apply([[3, '1', 'gap', 'sm']])).toBe(true)
        expect(listener).toHaveBeenCalledTimes(1)
        expect(store.get('1')).toMatchObject({ properties: { gap: 'sm' } })
    })
})
