import type { RenewAppUiAssets } from './Hooks/useAppUiAssetLease.ts'
import { renewAppUiAssetsHandler } from './middleware.ts'

export const renewAppUiAssets: RenewAppUiAssets = (data, signal) =>
    renewAppUiAssetsHandler({ data, signal })
