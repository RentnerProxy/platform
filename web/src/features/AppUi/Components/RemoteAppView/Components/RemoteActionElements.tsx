import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { LoaderCircle } from 'lucide-react'
import { useContext, useMemo } from 'react'

import { ActionMenu } from '@/shared/ActionMenu/index.tsx'
import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import { ConfirmDialog } from '@/shared/Modal/Components/ConfirmDialog.tsx'
import useRemoteButtonLogic from '../Hooks/useRemoteButtonLogic.ts'
import { useRemoteFormState } from '../Hooks/useRemoteForm.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import { useRemoteAppView } from '../Hooks/useRemoteUiEntry.ts'
import { RemoteFormContext } from '../remoteElementContexts.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'
import RemoteUiIcon from './RemoteUiIcon.tsx'

/**
 * A button that sends press. A submit button saves the form it names, or the form it sits in, and
 * is enabled only while that form may be saved.
 */
export function RemoteButton({ entry, emit }: RemoteElementProps) {
    const { label, variant, icon, disabled, pending, pendingLabel, confirm, type, form } =
        useRemoteProperties(uiKitCatalog['ui-button'].properties, entry)
    const { forms } = useRemoteAppView()
    const surroundingForm = useContext(RemoteFormContext)
    const target = type === 'submit' ? (form ?? surroundingForm) : undefined
    const targetState = useRemoteFormState(target)
    const { state, handler } = useRemoteButtonLogic(confirm !== undefined, () => {
        if (target !== undefined) forms.submit(target)
        emit('press')
    })
    return (
        <>
            <button
                type="button"
                className={buttonClassName(variant ?? 'secondary')}
                disabled={
                    disabled === true ||
                    pending === true ||
                    (target !== undefined && targetState?.canSubmit !== true)
                }
                aria-busy={pending === true ? true : undefined}
                onClick={handler.handlePress}
            >
                {pending ? (
                    <LoaderCircle
                        aria-hidden="true"
                        className="size-4 animate-spin motion-reduce:animate-none"
                    />
                ) : icon ? (
                    <RemoteUiIcon icon={icon} className="size-4" />
                ) : null}
                {pending && pendingLabel ? pendingLabel : label}
            </button>
            {confirm ? (
                <ConfirmDialog
                    open={state.confirming}
                    onOpenChange={handler.handleConfirmOpenChange}
                    title={confirm.heading}
                    description={confirm.description}
                    {...(confirm.confirmLabel ? { confirmLabel: confirm.confirmLabel } : {})}
                    destructive={confirm.destructive === true}
                    onConfirm={handler.handleConfirm}
                />
            ) : null}
        </>
    )
}

export function RemoteActionMenu({ entry, emit }: RemoteElementProps) {
    const { label, items } = useRemoteProperties(uiKitCatalog['ui-action-menu'].properties, entry)
    const menuItems = useMemo(
        () =>
            items.map((item) => ({
                id: item.id,
                label: item.label,
                ...(item.description ? { description: item.description } : {}),
                ...(item.destructive ? { destructive: true } : {}),
                ...(item.disabled ? { disabled: true } : {}),
                onSelect: () => emit('select', { id: item.id }),
            })),
        [emit, items],
    )
    return <ActionMenu ariaLabel={label} items={menuItems} openOnHover={false} />
}
