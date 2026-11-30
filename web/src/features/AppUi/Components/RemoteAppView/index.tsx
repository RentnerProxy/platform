import { useContext, useId, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'

import { createRemoteFormStore } from '@/lib/AppUi/remote-forms.ts'
import { REMOTE_UI_ROOT } from '@/lib/AppUi/remote-tree.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { AppDialogSurfaceContext } from '../../appDialogSurfaceContext.ts'
import { AppDraftHandoffContext } from '../../appDraftHandoffContext.ts'
import CarriedDraftsNotice from './Components/CarriedDraftsNotice.tsx'
import { RemoteNode } from './Components/RemoteNode.tsx'
import useRemoteUiEntry, {
    useRemoteChildEntries,
    useRemoteUiDrawn,
} from './Hooks/useRemoteUiEntry.ts'
import { RemoteAppViewContext } from './remoteAppViewContext.ts'
import { RemoteEmbeddedDialogContext } from './remoteElementContexts.ts'
import type { RemoteAppViewProps } from './Types/remote-app-view.types.ts'
import AppContentSkeleton from '../AppContentSkeleton.tsx'

const noChildren: readonly { readonly id: string; readonly slot: string | undefined }[] = []

/**
 * An app drawn with the platform's own components from the UI kit tree it sends. The app's code
 * keeps running in its hidden sandboxed frame; only checked elements and properties reach the page.
 */
export default function RemoteAppView({ store, onEvent, fill }: RemoteAppViewProps) {
    const [forms] = useState(createRemoteFormStore)
    const idPrefix = `app-${useId().replaceAll(/[^A-Za-z0-9_-]/gu, '')}`
    const context = useMemo(
        () => ({ store, forms, onEvent, idPrefix }),
        [forms, idPrefix, onEvent, store],
    )
    // Unsaved changes survive an app update: the previous view hands its drafts over, and each
    // returns when the new generation draws its form. Before the first paint, so none is missed.
    const handoff = useContext(AppDraftHandoffContext)
    useLayoutEffect(() => {
        const carried = handoff?.take()
        if (carried) forms.carry(carried)
        return () => handoff?.keep(forms.unsavedDrafts())
    }, [forms, handoff])
    const carry = useSyncExternalStore(forms.subscribe, forms.carryResult, forms.carryResult)
    const [noticeDismissed, setNoticeDismissed] = useState(false)
    const showCarry = !noticeDismissed && (carry.restored > 0 || carry.dropped.length > 0)
    return (
        <RemoteAppViewContext value={context}>
            <div
                className={`@container grid w-full min-w-0 content-start gap-5 ${fill ? 'h-full overflow-y-auto' : ''}`}
            >
                {showCarry ? (
                    <CarriedDraftsNotice carry={carry} onDismiss={() => setNoticeDismissed(true)} />
                ) : null}
                <RemoteRoot />
            </div>
        </RemoteAppViewContext>
    )
}

/**
 * The app's root nodes. In a platform dialog, a root made of one `ui-dialog` becomes that dialog
 * instead of opening a second one inside it.
 */
function RemoteRoot() {
    const { t } = useTranslationStore()
    const surface = useContext(AppDialogSurfaceContext)
    const root = useRemoteUiEntry(REMOTE_UI_ROOT)
    const drawn = useRemoteUiDrawn()
    const children = root?.type === 'root' ? root.children : noChildren
    const entries = useRemoteChildEntries(children)
    const nodes = entries.filter((entry) => entry?.type !== 'comment')
    const [only] = nodes
    const embedded =
        surface && nodes.length === 1 && only?.type === 'element' && only.element === 'ui-dialog'
            ? only.id
            : undefined

    if (!drawn) return <AppContentSkeleton label={t('appUi.loading')} />
    return (
        <RemoteEmbeddedDialogContext value={embedded}>
            {children.map((child) => (
                <RemoteNode key={child.id} id={child.id} />
            ))}
        </RemoteEmbeddedDialogContext>
    )
}
