import { z } from 'zod'
import { HOST_MONITORING_UI } from '@/config/host-monitoring-ui.config.ts'
import { readBoundedStream, ResponseBodyLimitError } from '@/lib/Http/readBoundedStream.ts'
import { hostMonitoringSummarySchema } from './validation.ts'
import { hostMonitoringAppSummaryResponseSchema } from './hostMonitoringResponses.ts'
import type { HostMonitoringAppSummary } from './Types/host-monitoring-app.types.ts'

const publicError = z.strictObject({
    error: z.enum([
        'authentication_required',
        'permission_denied',
        'invalid_input',
        'rate_limited',
        'not_handed_off',
        'service_unavailable',
    ]),
})

type HostMonitoringClientErrorCode =
    z.output<typeof publicError>['error'] | 'invalid_response' | 'aborted'

export class HostMonitoringClientError extends Error {
    constructor(readonly code: HostMonitoringClientErrorCode) {
        super(code)
    }
}

async function request(params: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.timeout(HOST_MONITORING_UI.requestTimeoutMs)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
        combined.throwIfAborted()
        const response = await fetch('/api/admin/monitoring/app-summary?' + params, {
            method: 'GET',
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            redirect: 'error',
            cache: 'no-store',
            signal: combined,
        })
        if (
            !response.body ||
            response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
                'application/json'
        )
            throw new HostMonitoringClientError('invalid_response')
        const bytes = await readBoundedStream(
            response.body,
            HOST_MONITORING_UI.responseLimitBytes,
            combined,
        )
        let value: unknown
        try {
            value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        } catch {
            throw new HostMonitoringClientError('invalid_response')
        }
        if (!response.ok) {
            const failure = publicError.safeParse(value)
            throw new HostMonitoringClientError(
                failure.success ? failure.data.error : 'service_unavailable',
            )
        }
        combined.throwIfAborted()
        return value
    } catch (error) {
        if (signal?.aborted) throw new HostMonitoringClientError('aborted')
        if (error instanceof HostMonitoringClientError) throw error
        if (error instanceof ResponseBodyLimitError)
            throw new HostMonitoringClientError('invalid_response')
        throw new HostMonitoringClientError('service_unavailable')
    }
}

/** The state of each host from the monitoring app, once an app owns monitoring. */
export async function getHostMonitoringAppSummary(
    proxyHostIds: readonly string[],
    signal?: AbortSignal,
): Promise<HostMonitoringAppSummary> {
    const input = hostMonitoringSummarySchema.safeParse({ proxyHostIds: [...proxyHostIds] })
    if (!input.success) throw new HostMonitoringClientError('invalid_input')
    const params = new URLSearchParams({ proxyHostIds: input.data.proxyHostIds.join(',') })
    const result = hostMonitoringAppSummaryResponseSchema.safeParse(await request(params, signal))
    // The request carried the validated IDs, so check the answer against those, not the caller's array.
    const requested = new Set(input.data.proxyHostIds)
    if (
        !result.success ||
        (result.data.status === 'available' &&
            result.data.hosts.some((host) => !requested.has(host.proxyHostId)))
    )
        throw new HostMonitoringClientError('invalid_response')
    return result.data
}
