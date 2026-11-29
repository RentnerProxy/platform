import { useMemo } from 'react'

import { REMOTE_UI_ROOT } from '@/lib/AppUi/remote-tree.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { RemoteNode } from './Components/RemoteNode.tsx'
import useRemoteUiEntry, { useRemoteUiDrawn } from './Hooks/useRemoteUiEntry.ts'
import { RemoteAppViewContext } from './remoteAppViewContext.ts'
import type { RemoteAppViewProps } from './Types/remote-app-view.types.ts'

/**
 * An app drawn with the platform's own components from the UI kit tree it sends. The app's code
 * keeps running in its hidden sandboxed frame; only checked elements and properties reach the page.
 */
export default function RemoteAppView({ store, onEvent, fill }: RemoteAppViewProps) {
    const context = useMemo(() => ({ store, onEvent }), [onEvent, store])
    return (
        <RemoteAppViewContext value={context}>
            <div
                className={`@container grid w-full min-w-0 content-start gap-5 ${fill ? 'h-full overflow-y-auto' : ''}`}
            >
                <RemoteRoot />
            </div>
        </RemoteAppViewContext>
    )
}

function RemoteRoot() {
    const { t } = useTranslationStore()
    const root = useRemoteUiEntry(REMOTE_UI_ROOT)
    const drawn = useRemoteUiDrawn()
    if (!drawn)
        return <output className="block p-3 text-sm text-muted">{t('appUi.loading')}</output>
    const children = root?.type === 'root' ? root.children : []
    return children.map((child) => <RemoteNode key={child.id} id={child.id} />)
}
