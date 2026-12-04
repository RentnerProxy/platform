import { useCallback, useEffect, useState } from 'react'

/** Give normal close and save actions time to finish before adding a visible escape action. */
export default function useAppDialogEscape(waiting: boolean, onForceClose: () => void) {
    const [showEscape, setShowEscape] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [wasWaiting, setWasWaiting] = useState(waiting)
    if (wasWaiting !== waiting) {
        setWasWaiting(waiting)
        if (!waiting) {
            setShowEscape(false)
            setConfirming(false)
        }
    }

    useEffect(() => {
        if (!waiting) return
        const timer = setTimeout(() => setShowEscape(true), 2_000)
        return () => clearTimeout(timer)
    }, [waiting])

    return {
        state: { showEscape, confirming },
        handler: {
            openConfirmation: useCallback(() => setConfirming(true), []),
            setConfirming,
            forceClose: () => {
                setConfirming(false)
                onForceClose()
            },
        },
    }
}
