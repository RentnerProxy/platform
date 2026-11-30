import { useEffect, useEffectEvent, useRef } from 'react'

/** How long the pointer rests on a control before its target is prepared. */
export const OPEN_INTENT_DELAY_MS = 150

/**
 * Handlers that call `onIntent` when the user is about to open a control: the pointer rests on
 * it for a moment, or keyboard focus reaches it. Sweeping the pointer across a table does not.
 */
export default function useOpenIntent(onIntent: (() => void) | undefined) {
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
    const intent = useEffectEvent(() => onIntent?.())
    const cancel = () => {
        if (timer.current !== undefined) clearTimeout(timer.current)
        timer.current = undefined
    }
    useEffect(
        () => () => {
            if (timer.current !== undefined) clearTimeout(timer.current)
        },
        [],
    )
    return {
        onPointerEnter: () => {
            cancel()
            timer.current = setTimeout(() => {
                timer.current = undefined
                intent()
            }, OPEN_INTENT_DELAY_MS)
        },
        onPointerLeave: cancel,
        onFocus: () => {
            cancel()
            intent()
        },
    }
}
