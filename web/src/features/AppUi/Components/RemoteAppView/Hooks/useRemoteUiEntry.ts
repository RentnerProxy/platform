import { useCallback, useContext, useMemo, useSyncExternalStore } from 'react'

import { RemoteAppViewContext } from '../remoteAppViewContext.ts'

/** The tree, form drafts and event sink of the app view this element is drawn in. */
export function useRemoteAppView() {
    const context = useContext(RemoteAppViewContext)
    if (!context) throw new Error('Remote UI nodes need a RemoteAppView.')
    return context
}

/**
 * One node's entry. Entries are immutable and an accepted batch replaces only the ones it changed,
 * so a node renders again only when its own entry, or its list of children, changes.
 */
export default function useRemoteUiEntry(id: string) {
    const { store } = useRemoteAppView()
    const read = useCallback(() => store.get(id), [id, store])
    return useSyncExternalStore(store.subscribe, read, read)
}

/**
 * The entries of some children, for elements that draw from their children's properties. It reads
 * them again after every accepted batch; only the few elements that need it pay for that.
 */
export function useRemoteChildEntries(children: readonly { readonly id: string }[]) {
    const { store } = useRemoteAppView()
    const tree = useSyncExternalStore(store.subscribe, store.tree, store.tree)
    return useMemo(() => children.map((child) => tree.entries.get(child.id)), [children, tree])
}

/** Whether the app has sent its first batch; an accepted batch may still draw nothing. */
export function useRemoteUiDrawn() {
    const { store } = useRemoteAppView()
    const read = useCallback(() => store.revision() > 0, [store])
    return useSyncExternalStore(store.subscribe, read, read)
}
