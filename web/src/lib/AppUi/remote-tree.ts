import {
    parseUiKitProperties,
    uiKitAccepts,
    uiKitCatalog,
    uiKitLimits,
    type UiKitElement,
    type uiKitEvents,
} from '@rentnerproxy/app-contracts'
import { remoteMutationRecord } from '@rentnerproxy/app-contracts/schemas'

/*
 * The host's copy of the element tree an app renders through Remote DOM (UI bridge 1.3.0). Every
 * batch is checked against the UI kit catalog and the tree limits and applied as a whole: entries
 * are immutable, so a rejected batch leaves the drawn tree untouched and an accepted one replaces
 * only the entries it changed. Comments are kept so Remote DOM's child indexes stay aligned.
 */

export const REMOTE_UI_ROOT = '~'

export type RemoteUiEvent = (typeof uiKitEvents)[number]
type RemoteUiChild = { readonly id: string; readonly slot: string | undefined }
export type RemoteUiElementEntry = {
    readonly type: 'element'
    readonly id: string
    readonly element: UiKitElement
    readonly properties: Readonly<Record<string, unknown>>
    readonly slot: string | undefined
    readonly listeners: readonly RemoteUiEvent[]
    readonly children: readonly RemoteUiChild[]
}
type RemoteUiTextEntry = {
    readonly type: 'text' | 'comment'
    readonly id: string
    readonly data: string
}
type RemoteUiRootEntry = {
    readonly type: 'root'
    readonly id: typeof REMOTE_UI_ROOT
    readonly children: readonly RemoteUiChild[]
}
export type RemoteUiEntry = RemoteUiRootEntry | RemoteUiElementEntry | RemoteUiTextEntry
export type RemoteUiTree = {
    readonly entries: ReadonlyMap<string, RemoteUiEntry>
    readonly parents: ReadonlyMap<string, string>
    /** The number of accepted batches; zero until the app sent its first one. */
    readonly revision: number
}

// The wire shapes after the contract schema accepted a record.
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
type WireElement = {
    id: string
    type: 1
    element: UiKitElement
    properties?: Record<string, unknown>
    attributes?: { slot?: string }
    eventListeners?: Partial<Record<RemoteUiEvent, true>>
    children: WireNode[]
}
type WireNode = WireElement | { id: string; type: 3 | 8; data: string }
type WireRecord =
    | [0, string, WireNode, number]
    | [1, string, number]
    | [2, string, string]
    | [3, string, string, JsonValue, (1 | 2 | 3)?]

// Entries this batch created or copied; they may change in place until the batch ends.
type DraftElement = {
    type: 'element'
    id: string
    element: UiKitElement
    properties: Readonly<Record<string, unknown>>
    slot: string | undefined
    listeners: readonly RemoteUiEvent[]
    children: RemoteUiChild[]
}
type DraftEntry =
    | { type: 'root'; id: typeof REMOTE_UI_ROOT; children: RemoteUiChild[] }
    | DraftElement
    | { type: 'text' | 'comment'; id: string; data: string }

class RemoteUiRejection extends Error {}

function reject(reason: string): never {
    throw new RemoteUiRejection(reason)
}

/** The contract schema decides the record shape; the catalog and tree checks follow below. */
function isWireRecord(value: unknown): value is WireRecord {
    return remoteMutationRecord.safeParse(value).success
}

/** Text and comment entries hold data, never children. */
function isLeaf<Entry extends { type: string }>(
    entry: Entry,
): entry is Extract<Entry, { type: 'text' | 'comment' }> {
    return entry.type === 'text' || entry.type === 'comment'
}

function knownEvent(element: UiKitElement, name: string) {
    return uiKitCatalog[element].events.find((event) => event === name)
}

export const emptyRemoteUiTree: RemoteUiTree = {
    entries: new Map([[REMOTE_UI_ROOT, { type: 'root', id: REMOTE_UI_ROOT, children: [] }]]),
    parents: new Map(),
    revision: 0,
}

/**
 * A copy-on-write draft of one batch. Entries are copied the first time the batch changes them;
 * all others stay shared with the previous tree, which the batch never touches.
 */
class RemoteUiDraft {
    readonly entries: Map<string, RemoteUiEntry>
    readonly parents: Map<string, string>
    readonly #owned = new Map<string, DraftEntry>()

    constructor(tree: RemoteUiTree) {
        this.entries = new Map(tree.entries)
        this.parents = new Map(tree.parents)
    }

    #set(entry: DraftEntry) {
        this.entries.set(entry.id, entry)
        this.#owned.set(entry.id, entry)
    }

    #own(id: string): DraftEntry {
        const owned = this.#owned.get(id)
        if (owned) return owned
        const entry = this.entries.get(id) ?? reject('unknown node')
        const copy: DraftEntry = isLeaf(entry)
            ? { ...entry }
            : { ...entry, children: [...entry.children] }
        this.#set(copy)
        return copy
    }

    #container(id: string) {
        const entry = this.#own(id)
        if (isLeaf(entry)) reject('node has no children')
        return entry
    }

    #element(id: string) {
        const entry = this.#own(id)
        if (entry.type !== 'element') reject('not an element')
        return entry
    }

    #depth(id: string) {
        let depth = 0
        for (let current = id; current !== REMOTE_UI_ROOT; depth += 1) {
            current = this.parents.get(current) ?? reject('detached node')
        }
        return depth
    }

    insert(parentId: string, node: WireNode, index: number) {
        const parent = this.#container(parentId)
        if (index > parent.children.length) reject('child index out of range')
        const child = this.#add(parent, node, this.#depth(parentId) + 1)
        parent.children.splice(index, 0, child)
    }

    #add(parent: DraftEntry, node: WireNode, depth: number): RemoteUiChild {
        if (depth > uiKitLimits.depth) reject('tree too deep')
        if (this.entries.has(node.id)) reject('duplicate node')
        // The root entry is not a node, so the map may hold one entry more than the node limit.
        if (this.entries.size > uiKitLimits.nodes) reject('too many nodes')
        const parentElement = parent.type === 'element' ? parent.element : null
        this.parents.set(node.id, parent.id)

        if (node.type !== 1) {
            if (node.type === 3 && !uiKitAccepts(parentElement, 'text')) reject('text not accepted')
            this.#set({ type: node.type === 3 ? 'text' : 'comment', id: node.id, data: node.data })
            return { id: node.id, slot: undefined }
        }

        const slot = node.attributes?.slot
        if (!uiKitAccepts(parentElement, node.element, slot)) reject('element not accepted')
        const requested = Object.keys(node.eventListeners ?? {})
        if (requested.some((name) => !knownEvent(node.element, name))) reject('unknown event')
        const children: RemoteUiChild[] = []
        const entry: DraftElement = {
            type: 'element',
            id: node.id,
            element: node.element,
            properties: node.properties ?? {},
            slot,
            listeners: uiKitCatalog[node.element].events.filter((event) =>
                requested.includes(event),
            ),
            children,
        }
        this.#set(entry)
        for (const child of node.children) children.push(this.#add(entry, child, depth + 1))
        return { id: node.id, slot }
    }

    remove(parentId: string, index: number) {
        const parent = this.#container(parentId)
        const [removed] = parent.children.splice(index, 1)
        if (!removed) reject('child index out of range')
        this.#drop(removed.id)
    }

    #drop(id: string) {
        const entry = this.entries.get(id)
        this.entries.delete(id)
        this.parents.delete(id)
        this.#owned.delete(id)
        if (entry && !isLeaf(entry)) for (const child of entry.children) this.#drop(child.id)
    }

    text(id: string, data: string) {
        const entry = this.#own(id)
        if (!isLeaf(entry)) reject('not a text node')
        entry.data = data
    }

    update(id: string, name: string, value: JsonValue, kind: 1 | 2 | 3) {
        const entry = this.#element(id)
        if (kind === 1) this.#property(entry, name, value)
        else if (kind === 2) this.#slot(entry, name, value)
        else this.#listener(entry, name, value)
    }

    // Null clears a property, unless the element accepts null for it as an explicit empty value.
    #property(entry: DraftElement, name: string, value: JsonValue) {
        const assigned = { ...entry.properties, [name]: value }
        if (parseUiKitProperties(entry.element, assigned).success) {
            entry.properties = assigned
            return
        }
        const cleared = Object.fromEntries(
            Object.entries(entry.properties).filter(([key]) => key !== name),
        )
        if (value !== null || !parseUiKitProperties(entry.element, cleared).success)
            reject('invalid property')
        entry.properties = cleared
    }

    // A slot change moves the child between its parent's regions, so the parent changes as well.
    #slot(entry: DraftElement, name: string, value: JsonValue) {
        if (name !== 'slot' || (value !== null && typeof value !== 'string'))
            reject('unknown attribute')
        const slot = value ?? undefined
        const parent = this.#container(this.parents.get(entry.id) ?? reject('detached node'))
        const parentElement = parent.type === 'element' ? parent.element : null
        if (!uiKitAccepts(parentElement, entry.element, slot)) reject('element not accepted')
        const position = parent.children.findIndex((child) => child.id === entry.id)
        if (position < 0) reject('detached node')
        parent.children[position] = { id: entry.id, slot }
        entry.slot = slot
    }

    #listener(entry: DraftElement, name: string, value: JsonValue) {
        const event = knownEvent(entry.element, name)
        if (!event || (value !== true && value !== null)) reject('unknown event')
        entry.listeners = uiKitCatalog[entry.element].events.filter((known) =>
            known === event ? value === true : entry.listeners.includes(known),
        )
    }
}

/**
 * Apply one `remote:mutate` batch. Returns the new tree, or undefined when any record fails the
 * contract, the catalog or the limits; the caller then retires the frame.
 */
export function applyRemoteUiBatch(
    tree: RemoteUiTree,
    records: readonly unknown[],
): RemoteUiTree | undefined {
    if (records.length === 0 || records.length > uiKitLimits.recordsPerMessage) return undefined
    const draft = new RemoteUiDraft(tree)
    try {
        for (const record of records) {
            if (!isWireRecord(record)) reject('invalid record')
            switch (record[0]) {
                case 0:
                    draft.insert(record[1], record[2], record[3])
                    break
                case 1:
                    draft.remove(record[1], record[2])
                    break
                case 2:
                    draft.text(record[1], record[2])
                    break
                case 3:
                    draft.update(record[1], record[2], record[3], record[4] ?? 1)
                    break
            }
        }
    } catch (error) {
        if (error instanceof RemoteUiRejection) return undefined
        throw error
    }
    return { entries: draft.entries, parents: draft.parents, revision: tree.revision + 1 }
}

export type RemoteUiStore = {
    readonly apply: (records: readonly unknown[]) => boolean
    readonly get: (id: string) => RemoteUiEntry | undefined
    readonly revision: () => number
    /** The current immutable tree; a new object after every accepted batch. */
    readonly tree: () => RemoteUiTree
    readonly subscribe: (listener: () => void) => () => void
}

/** A subscribable tree for one mounted app; each drawn node reads only its own entry. */
export function createRemoteUiStore(): RemoteUiStore {
    let tree = emptyRemoteUiTree
    const listeners = new Set<() => void>()
    return {
        apply(records) {
            const next = applyRemoteUiBatch(tree, records)
            if (!next) return false
            tree = next
            for (const listener of listeners) listener()
            return true
        },
        get: (id) => tree.entries.get(id),
        revision: () => tree.revision,
        tree: () => tree,
        subscribe(listener) {
            listeners.add(listener)
            return () => {
                listeners.delete(listener)
            }
        },
    }
}
