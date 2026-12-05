import '@tanstack/react-start/server-only'
import { isAuthDomainError } from '@/server/Auth/Core/errors.server.ts'
import { RateLimitError } from '@/server/Valkey/rate-limiter.service.ts'
import { HostMonitoringError } from './host-monitoring.errors.ts'
import { hostMonitoringAppService } from './host-monitoring-app.context.server.ts'

function errorResponse(error: unknown, headers: Headers): Response {
    if (isAuthDomainError(error)) {
        if (error.code === 'service_unavailable' || error.code === 'user_not_active')
            return Response.json({ error: 'service_unavailable' }, { status: 503, headers })
        if (error.code === 'invalid_input')
            return Response.json({ error: 'invalid_input' }, { status: 400, headers })
        const unauthenticated = error.code === 'authentication_required'
        return Response.json(
            { error: unauthenticated ? 'authentication_required' : 'permission_denied' },
            { status: unauthenticated ? 401 : 403, headers },
        )
    }
    if (error instanceof RateLimitError) {
        headers.set('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1_000))))
        return Response.json({ error: 'rate_limited' }, { status: 429, headers })
    }
    if (error instanceof HostMonitoringError) {
        const status = error.code === 'not_handed_off' ? 409 : 400
        return Response.json({ error: error.code }, { status, headers })
    }
    console.error('[host-monitoring] App summary temporarily unavailable.')
    return Response.json({ error: 'service_unavailable' }, { status: 503, headers })
}

export function createHostMonitoringAppHttpHandler(
    service: Pick<typeof hostMonitoringAppService, 'getAppSummary'> = hostMonitoringAppService,
) {
    return async function appSummary(request: Request): Promise<Response> {
        const headers = new Headers({
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
        })
        if (request.signal.aborted) return new Response(null, { status: 499, headers })
        if (request.method !== 'GET') {
            headers.set('Allow', 'GET')
            return Response.json({ error: 'invalid_input' }, { status: 405, headers })
        }
        try {
            const params = new URL(request.url).searchParams
            for (const key of params.keys())
                if (key !== 'proxyHostIds' || params.getAll(key).length !== 1)
                    throw new HostMonitoringError('invalid_input')
            return Response.json(
                await service.getAppSummary({
                    proxyHostIds: params.get('proxyHostIds')?.split(','),
                }),
                { headers },
            )
        } catch (error) {
            if (request.signal.aborted) return new Response(null, { status: 499, headers })
            return errorResponse(error, headers)
        }
    }
}

export const hostMonitoringAppHttpHandler = createHostMonitoringAppHttpHandler()
