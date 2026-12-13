import { beforeEach, expect, mock, test } from 'bun:test'
import { CertificateDomainError } from '@/server/Admin/CertificateManagement/certificates.errors.ts'
import { AppRuntimeProblem } from '@/server/AppRuntime/problem.ts'
import { createMiddlewareHarness } from '@/tests/Helpers/middlewareCoverage.ts'

const boundary = await createMiddlewareHarness()
const origin = 'https://platform.example.test'
const sessionId = '0198d98a-0000-7000-8000-000000000001'
const getSession = mock(() => Promise.resolve({ id: sessionId }))
const load = mock(() => Promise.resolve({ revision: 'a'.repeat(64), pool: null }))
const preview = mock(() => Promise.resolve({ confirmation: 'b'.repeat(64) }))
const save = mock(() => Promise.resolve('applied'))
let request: Request

await mock.module('@tanstack/react-start/server', () => ({
    getRequest: () => request,
    setResponseHeader: (name: string, value: string) => boundary.headers.set(name, value),
}))
const env = await import('@/server/env.server.ts')
await mock.module('@/server/env.server.ts', () => ({ ...env, getPublicOrigin: () => origin }))
await mock.module('@/server/Auth/Access/sessions.service.ts', () => ({
    getCurrentSessionService: getSession,
}))
await mock.module('@/server/AppRuntime/ui/host-pool-editor.server.ts', () => ({
    hostPoolEditor: { load, preview, save, previewReturn: preview, returnToPlatform: save },
}))
const handlers = await import('@/features/AppUi/HostPoolEditor/middleware.ts')
beforeEach(() => {
    boundary.reset()
    getSession.mockClear()
    load.mockClear()
    preview.mockClear()
    save.mockClear()
})

const input = {
    installationId: 'load-balancer',
    generation: 1,
    hostId: '0198d98a-0000-7000-8000-000000000002',
    revision: 'a'.repeat(64),
    policy: 'first',
    members: [{ host: 'pool.internal', port: 443 }],
}

function setRequest(header: string | null, method = 'POST') {
    request = new Request(origin + '/app-action', {
        method,
        ...(header !== null && { headers: { Origin: header } }),
    })
}

test('loading a pool uses the authenticated session and cannot be cached', async () => {
    const { installationId, generation, hostId } = input
    const binding = { installationId, generation, hostId }
    const handler = handlers.loadHostPoolEditorHandler
    setRequest(null, 'GET')
    expect(boundary.methods.get(handler)).toBe('GET')
    expect(await boundary.invoke(handler, binding)).toMatchObject({
        ok: true,
        data: { pool: null },
    })
    expect(load).toHaveBeenCalledWith(sessionId, binding, expect.any(AbortSignal))
    expect(boundary.headers.get('Cache-Control')).toBe('private, no-store')
})

const mutations = [
    [handlers.previewHostPoolEditorHandler, preview, input],
    [
        handlers.saveHostPoolEditorHandler,
        save,
        { ...input, takeOwnership: true, confirmation: 'b'.repeat(64) },
    ],
] as const

test.each(mutations)(
    'pool changes require same-origin POSTs before session or editor work',
    async (handler, service, data) => {
        expect(boundary.methods.get(handler)).toBe('POST')
        for (const header of [null, 'null', 'https://other.example.test']) {
            setRequest(header)
            // oxlint-disable-next-line no-await-in-loop -- Each call reads this mock request before the next case changes it.
            expect(await boundary.invoke(handler, data)).toEqual({
                ok: false,
                message: 'appUi.unavailable',
            })
        }
        setRequest(origin, 'GET')
        expect(await boundary.invoke(handler, data)).toMatchObject({ ok: false })
        expect(getSession).not.toHaveBeenCalled()
        expect(service).not.toHaveBeenCalled()
        setRequest(origin)
        expect(await boundary.invoke(handler, data)).toMatchObject({ ok: true })
        expect(service).toHaveBeenCalledWith(sessionId, data, expect.any(AbortSignal))
        expect(boundary.headers.get('Cache-Control')).toBe('private, no-store')
    },
)

test('returning a pool requires an explicit same-origin confirmation', async () => {
    const data = { hostId: input.hostId }
    const signed = { ...data, confirmation: 'b'.repeat(64) }
    setRequest(null)
    expect(await boundary.invoke(handlers.previewHostPoolReturnHandler, data)).toMatchObject({
        ok: false,
    })
    setRequest('https://other.example.test')
    expect(await boundary.invoke(handlers.returnHostPoolToPlatformHandler, signed)).toMatchObject({
        ok: false,
    })
    expect(getSession).not.toHaveBeenCalled()
    setRequest(origin)
    expect(await boundary.invoke(handlers.previewHostPoolReturnHandler, data)).toMatchObject({
        ok: true,
    })
    expect(preview).toHaveBeenCalledWith(sessionId, input.hostId, expect.any(AbortSignal))
    expect(await boundary.invoke(handlers.returnHostPoolToPlatformHandler, signed)).toMatchObject({
        ok: true,
    })
    expect(save).toHaveBeenCalledWith(
        sessionId,
        input.hostId,
        signed.confirmation,
        expect.any(AbortSignal),
    )
})

test('custom probe rejection provides instructions without returning the path', async () => {
    setRequest(origin)
    preview.mockRejectedValueOnce(
        new AppRuntimeProblem(422, 'privateProbeTargets', '/private?never=returned'),
    )
    expect(await boundary.invoke(handlers.previewHostPoolEditorHandler, input)).toEqual({
        ok: false,
        message: 'admin.proxyHosts.upstreamPool.privateProbeTargets',
    })
})

test('certificate failures provide a precise localized message for preview and save', async () => {
    setRequest(origin)
    preview.mockRejectedValueOnce(new CertificateDomainError('certificate_expired'))
    expect(await boundary.invoke(handlers.previewHostPoolEditorHandler, input)).toEqual({
        ok: false,
        message: 'admin.certificates.errors.certificate_expired',
    })
    save.mockRejectedValueOnce(new CertificateDomainError('domain_mismatch'))
    expect(
        await boundary.invoke(handlers.saveHostPoolEditorHandler, {
            ...input,
            takeOwnership: true,
            confirmation: 'b'.repeat(64),
        }),
    ).toEqual({ ok: false, message: 'admin.certificates.errors.domain_mismatch' })
})
