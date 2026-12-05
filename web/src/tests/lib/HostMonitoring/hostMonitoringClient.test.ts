import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { HOST_MONITORING_UI } from '@/config/host-monitoring-ui.config.ts'
import { getHostMonitoringAppSummary } from '@/lib/HostMonitoring/hostMonitoringClient.ts'
import type {
    HostMonitoringAppHost,
    HostMonitoringAppSummary,
} from '@/lib/HostMonitoring/Types/host-monitoring-app.types.ts'

const hostId = '0198d98a-0000-7000-8000-000000000001'
const foreignId = '0198d98a-0000-7000-8000-000000000003'
const sample = {
    proxyHostId: hostId,
    state: 'healthy',
    latencyMs: 12,
    observedAt: '2026-10-28T12:00:00.000Z',
} satisfies HostMonitoringAppHost
const available = {
    status: 'available',
    installationId: 'monitoring-app',
    hosts: [sample],
} satisfies HostMonitoringAppSummary
const unavailable = { status: 'unavailable' } satisfies HostMonitoringAppSummary

function respond(value: unknown, status = 200) {
    return spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(value, { status }))
}

afterEach(() => mock.restore())

describe('monitoring app browser API boundary', () => {
    test('requests one scoped batch from the app provider summary', async () => {
        const fetchMock = respond(available)
        expect(await getHostMonitoringAppSummary([hostId])).toEqual(available)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [path, options] = fetchMock.mock.calls[0]!
        expect(path).toBe(`/api/admin/monitoring/app-summary?proxyHostIds=${hostId}`)
        expect(options).toMatchObject({
            method: 'GET',
            credentials: 'same-origin',
            redirect: 'error',
            cache: 'no-store',
            headers: { accept: 'application/json' },
        })
    })

    test('accepts a maximum batch and permits uncovered hosts to be absent', async () => {
        const ids = Array.from(
            { length: 100 },
            (_, index) => `0198d98a-0000-7000-8000-${String(index).padStart(12, '0')}`,
        )
        const fetchMock = respond(available)
        expect(await getHostMonitoringAppSummary(ids)).toEqual(available)
        const url = new URL(String(fetchMock.mock.calls[0]![0]), 'https://admin.example.com')
        expect(url.searchParams.get('proxyHostIds')?.split(',')).toEqual(ids)
    })

    test.each(
        [
            [],
            [hostId, hostId],
            ['invalid'],
            Array.from(
                { length: 101 },
                (_, index) => `0198d98a-0000-7000-8000-${String(index).padStart(12, '0')}`,
            ),
        ].map((ids) => ({ ids })),
    )('rejects invalid batches before making a request', async ({ ids }) => {
        const fetchMock = respond(available)
        await expect(getHostMonitoringAppSummary(ids)).rejects.toMatchObject({
            code: 'invalid_input',
        })
        expect(fetchMock).not.toHaveBeenCalled()
    })

    test.each([
        { ...available, hosts: [{ ...sample, proxyHostId: foreignId }] },
        { ...available, hosts: [{ ...sample, observedAt: 'invalid' }] },
        { ...available, hosts: [{ ...sample, privateField: 'private' }] },
        { ...available, hosts: Array.from({ length: 101 }, () => sample) },
    ])('rejects foreign, malformed, private or unbounded provider samples', async (value) => {
        respond(value)
        await expect(getHostMonitoringAppSummary([hostId])).rejects.toMatchObject({
            code: 'invalid_response',
        })
    })

    test('accepts an unavailable provider response', async () => {
        respond(unavailable)
        expect(await getHostMonitoringAppSummary([hostId])).toEqual(unavailable)
    })

    test.each([
        'authentication_required',
        'permission_denied',
        'rate_limited',
        'invalid_input',
        'not_handed_off',
        'service_unavailable',
    ])('preserves closed public error code %s', async (error) => {
        respond({ error }, error === 'not_handed_off' ? 409 : 403)
        await expect(getHostMonitoringAppSummary([hostId])).rejects.toMatchObject({
            code: error,
            message: error,
        })
    })

    test.each([
        { error: 'database_password=private' },
        { error: 'permission_denied', detail: 'private' },
    ])('does not expose an untrusted server error', async (value) => {
        respond(value, 500)
        await expect(getHostMonitoringAppSummary([hostId])).rejects.toMatchObject({
            code: 'service_unavailable',
            message: 'service_unavailable',
        })
    })

    test.each([
        new Response('{invalid', { headers: { 'content-type': 'application/json' } }),
        new Response(new Uint8Array([0xc3, 0x28]), {
            headers: { 'content-type': 'application/json' },
        }),
        new Response('null', { headers: { 'content-type': 'text/html' } }),
        new Response(null, { status: 204, headers: { 'content-type': 'application/json' } }),
    ])(
        'rejects malformed JSON, invalid UTF-8, wrong media types and absent bodies',
        async (response) => {
            spyOn(globalThis, 'fetch').mockResolvedValue(response)
            await expect(getHostMonitoringAppSummary([hostId])).rejects.toMatchObject({
                code: 'invalid_response',
            })
        },
    )

    test('bounds streaming responses independently of a forged content length and cancels the producer', async () => {
        let cancelled = false
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(HOST_MONITORING_UI.responseLimitBytes))
                controller.enqueue(new Uint8Array([1]))
            },
            cancel() {
                cancelled = true
            },
        })
        spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(body, {
                headers: { 'content-type': 'application/json', 'content-length': '1' },
            }),
        )
        await expect(getHostMonitoringAppSummary([hostId])).rejects.toMatchObject({
            code: 'invalid_response',
        })
        expect(cancelled).toBe(true)
    })

    test('accepts an exact-limit JSON body with an explicit UTF-8 media type', async () => {
        const json = JSON.stringify(unavailable)
        const body = json.padEnd(HOST_MONITORING_UI.responseLimitBytes, ' ')
        spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(body, {
                headers: { 'content-type': 'application/json; charset=utf-8' },
            }),
        )
        expect(await getHostMonitoringAppSummary([hostId])).toEqual(unavailable)
    })

    test('transport failures hide their private diagnostic text', async () => {
        spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private connection detail'))
        await expect(getHostMonitoringAppSummary([hostId])).rejects.toMatchObject({
            code: 'service_unavailable',
            message: 'service_unavailable',
        })
    })

    test('an already aborted request never calls fetch', async () => {
        const fetchMock = respond(unavailable)
        await expect(
            getHostMonitoringAppSummary([hostId], AbortSignal.abort()),
        ).rejects.toMatchObject({ code: 'aborted' })
        expect(fetchMock).not.toHaveBeenCalled()
    })

    test('cancelling a pending response cancels the body and reports an aborted request', async () => {
        const controller = new AbortController()
        let cancelled = false
        const { promise: started, resolve: reading } = Promise.withResolvers<void>()
        const body = new ReadableStream<Uint8Array>({
            pull() {
                reading()
            },
            cancel() {
                cancelled = true
            },
        })
        const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(body, { headers: { 'content-type': 'application/json' } }),
        )
        const pending = getHostMonitoringAppSummary([hostId], controller.signal)
        await started
        controller.abort()
        await expect(pending).rejects.toMatchObject({ code: 'aborted' })
        expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true)
        expect(cancelled).toBe(true)
    })
})
