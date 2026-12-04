import '@tanstack/react-start/server-only'

import { z } from 'zod'
import { APP_UI_ASSET_LEASE_MS } from '@/config/app-ui.config.ts'
import { appUiAssetHeaders, appUiAssetType } from '@/lib/AppUi/asset-policy.ts'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'
import {
    decodeBase64Url,
    decryptSecret,
    encryptSecret,
} from '@/server/Auth/Core/encryption.server.ts'
import { getValkeyClient } from '@/server/Valkey/client.server.ts'
import { appGenerationSchema, appIdSchema, appRecordId, appUidSchema } from '../contract.ts'
import { authorizeAppUi } from './access.server.ts'
import {
    appUiTokenPattern,
    nativeAppUiAsset,
    uiProblems,
    validUiPackagePath,
    type NativeAppUi,
} from './transport.server.ts'

const frameGrant = z.strictObject({
    appId: appIdSchema,
    installationId: appRecordId,
    generation: appGenerationSchema,
    uid: appUidSchema,
    document: z.string().refine(validUiPackagePath),
    sessionId: z.uuid(),
    expiresAt: z.number().int().positive(),
    assetLease: z.strictObject({ id: z.uuid(), bootstrapExpiresAt: z.number().int() }).optional(),
})

type FrameGrantUse = 'asset' | 'rpc'

function frameContext(origin: string, use: FrameGrantUse): string {
    return 'app-ui-frame:' + (use === 'asset' ? 'v2:' : 'v1:') + use + ':' + origin
}

function framePurpose(use: FrameGrantUse) {
    return use === 'asset' ? 'frame-asset' : 'frame-rpc'
}

async function sealFrameGrant(plaintext: string, origin: string, use: FrameGrantUse) {
    const { iv, ciphertext } = await encryptSecret(
        plaintext,
        frameContext(origin, use),
        framePurpose(use),
    )
    return (
        Buffer.from(iv).toString('base64url') + '.' + Buffer.from(ciphertext).toString('base64url')
    )
}

export async function appUiFrameSource(
    app: NativeAppUi,
    sessionId: string,
    sessionExpiresAt: Date,
    origin: string,
) {
    const { appId, installationId, generation, uid } = app
    const document = app.entrypoint.slice('ui/'.length)
    const expiresAt = sessionExpiresAt.getTime()
    const plaintext = JSON.stringify({
        appId,
        installationId,
        generation,
        uid,
        document,
        sessionId,
        expiresAt,
        assetLease: {
            id: crypto.randomUUID(),
            bootstrapExpiresAt: Math.min(expiresAt, Date.now() + APP_UI_ASSET_LEASE_MS),
        },
    })
    const [assetToken, frameToken] = await Promise.all([
        sealFrameGrant(plaintext, origin, 'asset'),
        sealFrameGrant(plaintext, origin, 'rpc'),
    ])
    return { src: APP_UI_PREFIX + assetToken + '/' + document, frameToken }
}

async function readFrameGrant(token: string, origin: string, use: FrameGrantUse) {
    const match = appUiTokenPattern.exec(token)
    if (!match?.[1] || !match[2]) return null
    const iv = decodeBase64Url(match[1])
    const ciphertext = decodeBase64Url(match[2])
    if (!iv || !ciphertext) return null
    try {
        const plaintext = await decryptSecret(
            { iv, ciphertext },
            frameContext(origin, use),
            framePurpose(use),
        )
        const result = frameGrant.safeParse(JSON.parse(plaintext))
        return result.success && result.data.expiresAt > Date.now() ? result.data : null
    } catch {
        return null
    }
}

export async function requireAppUiFrameGrant(
    token: string,
    binding: { installationId: string; generation: number },
    sessionId: string,
    origin: string,
) {
    const grant = await readFrameGrant(token, origin, 'rpc')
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
    const grant = await requireAppUiFrameGrant(token, binding, sessionId, origin)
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
    const grant = await readFrameGrant(token, origin, 'asset')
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
