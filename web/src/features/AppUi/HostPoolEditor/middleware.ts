import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import {
    hostPoolEditorBinding,
    hostPoolEditorPreview,
    hostPoolReturnPreview,
    hostPoolReturn,
    hostPoolEditorSave,
} from '@/lib/AppUi/host-pool-editor.ts'
import { CertificateDomainError } from '@/server/Admin/CertificateManagement/certificates.errors.ts'
import { ProxyHostDomainError } from '@/server/Admin/ProxyHostManagement/proxy-hosts.errors.ts'
import { AppRuntimeProblem } from '@/server/AppRuntime/problem.ts'
import { hostPoolEditor } from '@/server/AppRuntime/ui/host-pool-editor.server.ts'
import { appUiSignal, uiProblems } from '@/server/AppRuntime/ui/transport.server.ts'
import { getCurrentSessionService } from '@/server/Auth/Access/sessions.service.ts'
import { getPublicOrigin } from '@/server/env.server.ts'

async function poolAction<T>(
    run: (sessionId: string, signal: AbortSignal) => Promise<T>,
    checkOrigin = false,
) {
    setResponseHeader('Cache-Control', 'private, no-store')
    try {
        const request = getRequest()
        if (checkOrigin) {
            const origin = getPublicOrigin()
            if (request.method !== 'POST' || !origin || request.headers.get('origin') !== origin)
                throw uiProblems.forbidden
        }
        const session = await getCurrentSessionService()
        if (!session) throw uiProblems.frameRevoked
        return { ok: true as const, data: await run(session.id, appUiSignal(request)) }
    } catch (error) {
        if (error instanceof CertificateDomainError)
            return {
                ok: false as const,
                message: `admin.certificates.errors.${error.code}` as const,
            }
        if (error instanceof AppRuntimeProblem && error.code === 'privateProbeTargets')
            return {
                ok: false as const,
                message: 'admin.proxyHosts.upstreamPool.privateProbeTargets' as const,
            }
        const message =
            error instanceof AppRuntimeProblem && error.code === 'configurationConflict'
                ? ('admin.proxyHosts.config.errors.configuration_conflict' as const)
                : (error instanceof AppRuntimeProblem && error.code === 'invalidPool') ||
                    (error instanceof ProxyHostDomainError && error.code === 'invalid_input')
                  ? ('admin.proxyHosts.errors.invalid_input' as const)
                  : error instanceof ProxyHostDomainError && error.code === 'discovery_managed'
                    ? ('admin.proxyHosts.errors.discovery_managed' as const)
                    : ('appUi.unavailable' as const)
        return { ok: false as const, message }
    }
}

export const loadHostPoolEditorHandler = createServerFn({ method: 'GET' })
    .validator(hostPoolEditorBinding)
    .handler(({ data }) =>
        poolAction((sessionId, signal) => hostPoolEditor.load(sessionId, data, signal)),
    )

export const previewHostPoolEditorHandler = createServerFn({ method: 'POST' })
    .validator(hostPoolEditorPreview)
    .handler(({ data }) =>
        poolAction((sessionId, signal) => hostPoolEditor.preview(sessionId, data, signal), true),
    )

export const saveHostPoolEditorHandler = createServerFn({ method: 'POST' })
    .validator(hostPoolEditorSave)
    .handler(({ data }) =>
        poolAction((sessionId, signal) => hostPoolEditor.save(sessionId, data, signal), true),
    )

export const previewHostPoolReturnHandler = createServerFn({ method: 'POST' })
    .validator(hostPoolReturnPreview)
    .handler(({ data }) =>
        poolAction(
            (sessionId, signal) => hostPoolEditor.previewReturn(sessionId, data.hostId, signal),
            true,
        ),
    )

export const returnHostPoolToPlatformHandler = createServerFn({ method: 'POST' })
    .validator(hostPoolReturn)
    .handler(({ data }) =>
        poolAction(
            (sessionId, signal) =>
                hostPoolEditor.returnToPlatform(sessionId, data.hostId, data.confirmation, signal),
            true,
        ),
    )
