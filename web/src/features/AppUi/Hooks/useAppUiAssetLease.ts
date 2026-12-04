import { useEffect, useEffectEvent } from 'react'
import { APP_UI_ASSET_RENEWAL_MS, APP_UI_ASSET_RETRY_MS } from '@/config/app-ui.config.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'

type FrameProof = Pick<AppUiSummary, 'installationId' | 'generation'> & {
    readonly frameToken: string
}

export type RenewAppUiAssets = (proof: FrameProof, signal: AbortSignal) => Promise<boolean>

/** Renew only for a live document. Its original URL continues to serve deferred assets. */
export function useAppUiAssetLease(
    app: Pick<AppUiSummary, 'installationId' | 'generation'>,
    frameToken: string | undefined,
    renewAssets?: RenewAppUiAssets,
): void {
    const { installationId, generation } = app
    const enabled = renewAssets !== undefined
    const renew = useEffectEvent((proof: FrameProof, signal: AbortSignal) =>
        renewAssets?.(proof, signal),
    )

    useEffect(() => {
        if (!enabled || !frameToken) return
        const controller = new AbortController()
        const proof = { installationId, generation, frameToken }
        let timer: ReturnType<typeof setTimeout>
        let pending = false

        const run = () => {
            if (pending || controller.signal.aborted) return
            clearTimeout(timer)
            pending = true
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
            const settle = (renewed: boolean | undefined) => {
                pending = false
                if (!controller.signal.aborted) {
                    timer = setTimeout(
                        run,
                        renewed ? APP_UI_ASSET_RENEWAL_MS : APP_UI_ASSET_RETRY_MS,
                    )
                }
            }
            Promise.resolve()
                .then(() => renew(proof, signal))
                .then(settle, () => settle(false))
        }
        const onVisible = () => {
            if (document.visibilityState === 'visible') run()
        }
        const onPageShow = (event: PageTransitionEvent) => {
            if (event.persisted) run()
        }

        timer = setTimeout(run, APP_UI_ASSET_RENEWAL_MS)
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('pageshow', onPageShow)
        return () => {
            controller.abort()
            clearTimeout(timer)
            document.removeEventListener('visibilitychange', onVisible)
            window.removeEventListener('pageshow', onPageShow)
        }
    }, [enabled, frameToken, generation, installationId])
}
