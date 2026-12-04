import '@tanstack/react-start/server-only'

import { APP_UI_ASSET_LEASE_MS } from '@/config/app-ui.config.ts'
import { appUiAssetHeaders, appUiAssetType } from '@/lib/AppUi/asset-policy.ts'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'
import { getValkeyClient } from '@/server/Valkey/client.server.ts'
import { authorizeAppUi } from './access.server.ts'
import {
    nativeAppUiAsset,
    nativeAppUiFrameGrant,
    nativeAppUiFrameSource,
    uiProblems,
    validUiPackagePath,
    type NativeAppUi,
} from './transport.server.ts'

export async function appUiFrameSource(
    app: NativeAppUi,
    sessionId: string,
    sessionExpiresAt: Date,
    origin: string,
    signal: AbortSignal,
) {
    const { assetToken, frameToken, document } = await nativeAppUiFrameSource(
        app,
        sessionId,
        sessionExpiresAt.getTime(),
        origin,
        signal,
    )
    return { src: APP_UI_PREFIX + assetToken + '/' + document, frameToken }
}

export async function requireAppUiFrameGrant(
    token: string,
    binding: { installationId: string; generation: number },
    sessionId: string,
    origin: string,
    signal: AbortSignal,
) {
    const grant = await nativeAppUiFrameGrant(token, origin, 'rpc', signal)
    if (
        !grant ||
        grant.sessionId !== sessionId ||
        grant.installationId !== binding.installationId ||
        grant.generation !== binding.generation
    )
        throw uiProblems.frameRevoked
    return grant
}

function assetLeaseKey(id: string): string {
    return 'rentnerproxy:app-ui:asset-lease:' + id
}

/** The authenticated frame parent may renew the same URL without reloading the document. */
export async function renewAppUiAssetLease(
    token: string,
    binding: { installationId: string; generation: number },
    sessionId: string,
    origin: string,
    signal: AbortSignal,
): Promise<boolean> {
    const grant = await requireAppUiFrameGrant(token, binding, sessionId, origin, signal)
    if (!grant.assetLease) return false
    await authorizeAppUi(sessionId, grant, signal)
    signal.throwIfAborted()
    const ttl = Math.min(APP_UI_ASSET_LEASE_MS, grant.expiresAt - Date.now())
    if (ttl <= 0) return false
    const result = await getValkeyClient()?.send('SET', [
        assetLeaseKey(grant.assetLease.id),
        '1',
        'PX',
        String(ttl),
    ])
    return result === 'OK'
}

export async function serveAppUiAsset(
    request: Request,
    url: URL,
    origin: string,
    signal: AbortSignal,
    readDocumentSessionId: () => Promise<string | undefined>,
): Promise<Response> {
    if (request.method !== 'GET' || url.search) throw uiProblems.missing
    const [token, ...parts] = url.pathname.slice(APP_UI_PREFIX.length).split('/')
    const path = parts.join('/')
    if (!token || !validUiPackagePath(path)) throw uiProblems.missing
    const grant = await nativeAppUiFrameGrant(token, origin, 'asset', signal)
    if (!grant?.assetLease) throw uiProblems.missing
    const document = path === grant.document
    const contentType = appUiAssetType(request, path, document)
    if (!contentType) throw uiProblems.forbidden
    if (document && (await readDocumentSessionId()) !== grant.sessionId) throw uiProblems.forbidden
    const { bootstrapExpiresAt, id } = grant.assetLease
    if (
        bootstrapExpiresAt <= Date.now() &&
        (await getValkeyClient()?.get(assetLeaseKey(id))) !== '1'
    )
        throw uiProblems.missing
    await authorizeAppUi(grant.sessionId, grant, signal)
    const response = await nativeAppUiAsset(grant, path, signal)
    return new Response(response.body, {
        headers: appUiAssetHeaders(origin, token, contentType, document),
    })
}
