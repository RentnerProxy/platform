import { useEffect, useState, type ToggleEvent } from 'react'
import { getAppCatalogCrashLogHandler } from '../middleware.ts'

type CrashLogResult = Awaited<ReturnType<typeof getAppCatalogCrashLogHandler>>

export default function useCatalogCrashLogLogic(installationId: string) {
    const [isOpen, setOpen] = useState(false)
    const [result, setResult] = useState<CrashLogResult>()

    useEffect(() => {
        if (!isOpen) return
        const controller = new AbortController()
        void getAppCatalogCrashLogHandler({ data: installationId, signal: controller.signal })
            .then((log) => {
                if (!controller.signal.aborted) setResult(log)
            })
            .catch(() => {
                if (!controller.signal.aborted) setResult('unavailable')
            })
        return () => controller.abort()
    }, [installationId, isOpen])

    function handleToggle(event: ToggleEvent<HTMLDetailsElement>) {
        const open = event.currentTarget.open
        setOpen(open)
        if (!open) setResult(undefined)
    }

    return { state: { isOpen, result }, handler: { handleToggle } }
}
