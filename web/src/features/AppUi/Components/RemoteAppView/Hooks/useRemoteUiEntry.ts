import { useCallback, useContext, useSyncExternalStore } from 'react'

import { RemoteAppViewContext } from '../remoteAppViewContext.ts'

function useRemoteUiStore() {
    const context = useContext(RemoteAppViewContext)
    if (!context) throw new Error('Remote UI nodes need a RemoteAppView.')
    return context.store
}

/**
 * One node's entry. Entries are immutable and an accepted batch replaces only the ones it changed,
 * so a node renders again only when its own entry, or its list of children, changes.
 */
export default function useRemoteUiEntry(id: string) {
    const store = useRemoteUiStore()
    const read = useCallback(() => store.get(id), [id, store])
    return useSyncExternalStore(store.subscribe, read, read)
}

/** Whether the app has sent its first batch; an accepted batch may still draw nothing. */
export function useRemoteUiDrawn() {
    const store = useRemoteUiStore()
    const read = useCallback(() => store.revision() > 0, [store])
    return useSyncExternalStore(store.subscribe, read, read)
}
