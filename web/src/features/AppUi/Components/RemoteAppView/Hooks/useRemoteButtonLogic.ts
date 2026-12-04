import { useState } from 'react'

import type { RemoteButtonLogicResult } from '../Types/remote-app-view.types.ts'

/** A press, after the platform's confirmation dialog when the app asks for one. */
export default function useRemoteButtonLogic(
    confirms: boolean,
    press: () => void,
): RemoteButtonLogicResult {
    const [confirming, setConfirming] = useState(false)
    if (!confirms && confirming) setConfirming(false)
    return {
        state: { confirming },
        handler: {
            handlePress: () => {
                if (confirms) setConfirming(true)
                else press()
            },
            handleConfirm: () => {
                setConfirming(false)
                press()
            },
            handleConfirmOpenChange: setConfirming,
        },
    }
}
