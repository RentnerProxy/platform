import '@tanstack/react-start/server-only'

import { randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'

import { SESSION_COOKIE_NAME } from '@/config/auth.config.ts'
import {
    appUiAssetHeaders,
    appUiAssetType,
    appUiPrivateResourceHeaders,
} from '@/lib/AppUi/asset-policy.ts'
import { isAppUiPayload } from '@/lib/AppUi/bridge.ts'
import type { AppUiPayload, AppUiResult } from '@/lib/AppUi/contract.ts'
import { APP_UI_DEV_PREFIX, APP_UI_DEV_TOKEN } from '@/lib/AppUi/paths.ts'
import { hasOwnerRole } from '@/server/Auth/Access/rbac.service.ts'
import { getSessionByTokenService } from '@/server/Auth/Access/sessions.service.ts'
import type { CurrentSession } from '@/server/Auth/Core/Types/auth-service.types.ts'
import { getPublicOrigin } from '@/server/env.server.ts'
import { readAppUiActorInTransaction } from '../authority.server.ts'
import { appRuntimeTransaction } from '../services.server.ts'
import { AppRuntimeAuthorityError } from '../Types/authority.types.ts'
import { uiProblems } from './transport.server.ts'

/*
 * The dev server's preview of an app UI that is not installed: it serves the app's locally built
 * UI from APP_UI_DEV_DIR under the real asset policy and forwards its operations to the app's
 * local dev host at APP_UI_DEV_API. Every request is authorized by the current Owner session.
 */

const recordId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
const maxCallBytes = 1_048_576
// A reply holds one payload of at most 1 MiB and a small envelope around it.
const maxReplyBytes = maxCallBytes + 65_536
const callTimeoutMs = 15_000
const assetPath = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/u
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const frameLifetimeMs = 10 * 60 * 1_000
const maxFrames = 128
const documentSuffix = '/index.html'
const frames = new Map<string, { sessionId: string; origin: string; expiresAt: number }>()

const payload = z.custom<AppUiPayload>(isAppUiPayload)
const callInput = z.strictObject({
    requestId: recordId,
    operationId: recordId,
    idempotencyKey: recordId,
    permissionKeys: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u)).max(64),
    payload,
})
const devAnswer = z.union([
    z.strictObject({ ok: z.literal(true), payload }),
    z.strictObject({
        ok: z.literal(false),
        problem: z.object({
            status: z.number().int().min(400).max(599),
            code: z.string().min(1).max(64),
            title: z.string().min(1).max(200),
            type: z.string().min(1).max(200).optional(),
        }),
    }),
])

function production() {
    return process.env.NODE_ENV === 'production'
}

/** The absolute directory of the app's built UI, or undefined when the preview is off. */
export function appUiDevDirectory(): string | undefined {
    const value = process.env.APP_UI_DEV_DIR?.trim()
    return !production() && value && isAbsolute(value) ? value : undefined
}

/** The app's local dev host that answers operations; only a loopback address is accepted. */
export function appUiDevApi(): URL | undefined {
    const value = process.env.APP_UI_DEV_API?.trim()
    if (production() || !value || !URL.canParse(value)) return undefined
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
        loopbackHosts.has(url.hostname)
        ? url
        : undefined
}

function noStore(extra: Record<string, string> = {}) {
    return {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...extra,
    }
}

function missing() {
    return new Response(null, {
        status: 404,
        headers: noStore(appUiPrivateResourceHeaders),
    })
}

function answer(result: AppUiResult) {
    return Response.json(result, {
        headers: noStore({ 'Content-Security-Policy': "default-src 'none'; sandbox" }),
    })
}

/** Keep the same asset capability while the authenticated parent can still renew it. */
export function issueAppUiDevDocumentPath(
    session: CurrentSession,
    documentPath: string | null = null,
): string | null {
    const origin = getPublicOrigin()
    const now = Date.now()
    const expiresAt = Math.min(session.expiresAt.getTime(), now + frameLifetimeMs)
    if (!origin || !appUiDevDirectory() || !hasOwnerRole(session.user.roles) || expiresAt <= now)
        return null
    if (documentPath?.startsWith(APP_UI_DEV_PREFIX) && documentPath.endsWith(documentSuffix)) {
        const ticket = documentPath.slice(APP_UI_DEV_PREFIX.length, -documentSuffix.length)
        const frame = frames.get(ticket)
        if (frame?.sessionId === session.id && frame.origin === origin && frame.expiresAt > now) {
            frame.expiresAt = expiresAt
            frames.delete(ticket)
            frames.set(ticket, frame)
            return documentPath
        }
    }
    const ticket = randomBytes(32).toString('base64url')
    if (frames.size >= maxFrames) {
        const oldest = frames.keys().next()
        if (!oldest.done) frames.delete(oldest.value)
    }
    frames.set(ticket, { sessionId: session.id, origin, expiresAt })
    return `${APP_UI_DEV_PREFIX}${ticket}${documentSuffix}`
}

async function ownerSession(request: Request) {
    const token = new Bun.CookieMap(request.headers.get('cookie') ?? '').get(SESSION_COOKIE_NAME)
    const session = token ? await getSessionByTokenService(token) : null
    return session && hasOwnerRole(session.user.roles) ? session : null
}

async function ticketOwner(sessionId: string, signal: AbortSignal) {
    try {
        return await appRuntimeTransaction(signal, async (transaction) => {
            const { actor } = await readAppUiActorInTransaction(transaction, sessionId)
            return hasOwnerRole(actor.roles)
        })
    } catch (error) {
        if (error instanceof AppRuntimeAuthorityError) return false
        throw error
    }
}

/** A body as text, or undefined once it grows past `limit` bytes; nothing more is buffered. */
async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number) {
    if (!body) return undefined
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
        for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- Each chunk counts before the next one.
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > limit) {
                // The rest of the body is never read.
                void reader.cancel().catch(() => undefined)
                return undefined
            }
            chunks.push(value)
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
    } catch {
        return undefined
    }
}

async function asset(
    request: Request,
    path: string,
    ticket: string,
    origin: string,
    directory: string,
) {
    if (request.method !== 'GET' || !assetPath.test(path)) return undefined
    const document = path === 'index.html'
    const mime = appUiAssetType(request, path, document)
    if (!mime) return new Response(null, { status: 403, headers: noStore() })
    const root = await realpath(directory).catch(() => undefined)
    const file = root ? await realpath(resolve(root, path)).catch(() => undefined) : undefined
    // Links inside the directory may not lead out of it, also when the directory is a root.
    if (!root || !file) return undefined
    const inside = relative(root, file)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return undefined
    return new Response(Bun.file(file), {
        headers: appUiAssetHeaders(origin, `${APP_UI_DEV_TOKEN}/${ticket}`, mime, document),
    })
}

async function call(request: Request, origin: string): Promise<Response> {
    if (
        request.method !== 'POST' ||
        request.headers.get('origin') !== origin ||
        request.headers.get('sec-fetch-site') !== 'same-origin'
    )
        return answer({ ok: false, problem: uiProblems.forbidden.document() })
    const body = await readLimited(request.body, maxCallBytes)
    let decoded: unknown
    try {
        decoded = body === undefined ? undefined : JSON.parse(body)
    } catch {
        decoded = undefined
    }
    const parsed = callInput.safeParse(decoded)
    if (!parsed.success) return answer({ ok: false, problem: uiProblems.invalid.document() })
    const { requestId, ...forwarded } = parsed.data
    const api = appUiDevApi()
    if (!api)
        return answer({
            ok: false,
            problem: {
                ...uiProblems.unavailable.document(requestId),
                title: 'Set APP_UI_DEV_API to a loopback dev host to answer app operations.',
            },
        })
    try {
        const response = await fetch(api, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(forwarded),
            signal: AbortSignal.timeout(callTimeoutMs),
            redirect: 'error',
        })
        // The dev host's answer is read with a bound too, before it is decoded.
        const text = await readLimited(response.body, maxReplyBytes)
        if (text === undefined) throw new Error('The dev host answered too much')
        const reply = devAnswer.safeParse(JSON.parse(text))
        if (!reply.success) throw new Error('The dev host answered no app UI result')
        if (reply.data.ok) return answer(reply.data)
        const { status, code, title, type } = reply.data.problem
        return answer({
            ok: false,
            problem: {
                requestId,
                status,
                code,
                title,
                type: type ?? `urn:rentnerproxy:problem:${code}`,
            },
        })
    } catch {
        return answer({ ok: false, problem: uiProblems.upstream.document(requestId) })
    }
}

export async function serveAppUiDevPreview(request: Request, url: URL): Promise<Response> {
    const directory = appUiDevDirectory()
    const origin = getPublicOrigin()
    const path = url.pathname.slice(APP_UI_DEV_PREFIX.length)
    if (!directory || !origin || !url.pathname.startsWith(APP_UI_DEV_PREFIX) || url.search)
        return missing()
    if (path === 'call') return (await ownerSession(request)) ? call(request, origin) : missing()

    const separator = path.indexOf('/')
    const ticket = path.slice(0, separator)
    const file = path.slice(separator + 1)
    if (separator !== 43 || request.method !== 'GET' || !assetPath.test(file)) return missing()
    const frame = frames.get(ticket)
    if (!frame || frame.origin !== origin || frame.expiresAt <= Date.now()) return missing()
    // The document also needs the same Owner cookie. The opaque subresources use the capability
    // and re-read that session, including its current permissions and OIDC proof, for every file.
    const document = file === 'index.html'
    const authorized = document
        ? (await ownerSession(request))?.id === frame.sessionId
        : await ticketOwner(frame.sessionId, request.signal)
    if (frames.get(ticket) !== frame || frame.expiresAt <= Date.now()) return missing()
    if (!authorized) {
        if (!document) frames.delete(ticket)
        return missing()
    }
    return (await asset(request, file, ticket, origin, directory)) ?? missing()
}
