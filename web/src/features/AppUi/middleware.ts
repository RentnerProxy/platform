import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import type { AppUiHostTable, AppUiProblem } from '@/lib/AppUi/contract.ts'
import type { NativeAppPresentation } from '@/lib/AppUi/native-presentation.ts'
import { getCurrentSessionService } from '@/server/Auth/Access/sessions.service.ts'
import { getPublicOrigin } from '@/server/env.server.ts'
import { AppRuntimeProblem } from '@/server/AppRuntime/problem.ts'
import {
    activeAppUi,
    authorizeAppUi,
    listAuthorizedAppUis,
} from '@/server/AppRuntime/ui/access.server.ts'
import { appUiFrameSource, renewAppUiAssetLease } from '@/server/AppRuntime/ui/assets.server.ts'
import { readAppHostTables } from '@/server/AppRuntime/ui/host-table.server.ts'
import {
    authorizedNativeOperations,
    resolveNativePresentation,
} from '@/server/AppRuntime/ui/native-presentation.server.ts'
import {
    appHostTableInput,
    appUiEnabled,
    appUiFrameProof,
    appUiOpenInput,
    appUiSession,
    appUiSignal,
    uiProblems,
} from '@/server/AppRuntime/ui/transport.server.ts'

/**
 * The app columns and covered hosts for one page of the proxy host table. Any failure answers no
 * tables, which the table shows as unavailable for the columns the inventory declares.
 */
export const readAppHostTablesHandler = createServerFn({ method: 'POST' })
    .validator((input: unknown) => appHostTableInput.parse(input))
    .handler(async ({ data }): Promise<AppUiHostTable[]> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        const request = getRequest()
        const origin = getPublicOrigin()
        if (!appUiEnabled() || !origin || request.headers.get('origin') !== origin) return []
        const session = await getCurrentSessionService().catch(() => null)
        if (session?.id !== data.sessionId) return []
        return readAppHostTables(session.id, data.proxyHostIds, appUiSignal(request), {
            includeOwners: data.includeOwners,
        }).catch(() => [])
    })

export const listAppUisHandler = createServerFn({ method: 'GET' })
    .validator((input: unknown) => appUiSession.parse(input))
    .handler(async ({ data }) => {
        setResponseHeader('Cache-Control', 'private, no-store')
        if (!appUiEnabled()) return []
        const session = await getCurrentSessionService().catch(() => {
            throw uiProblems.unavailable
        })
        return session?.id === data.sessionId
            ? listAuthorizedAppUis(session.id, appUiSignal(getRequest()))
            : []
    })

type OpenAppUi =
    | {
          ok: true
          src: string
          frameToken: string
          native?: { presentation: NativeAppPresentation; operations: string[] }
      }
    | { ok: false; problem: AppUiProblem }

export const openAppUiHandler = createServerFn({ method: 'POST' })
    .validator((input: unknown) => appUiOpenInput.parse(input))
    .handler(async ({ data }): Promise<OpenAppUi> => {
        setResponseHeader('Cache-Control', 'private, no-store')
        try {
            const request = getRequest()
            const origin = getPublicOrigin()
            if (!appUiEnabled() || !origin) throw uiProblems.missing
            if (request.headers.get('origin') !== origin) throw uiProblems.forbidden
            const session = await getCurrentSessionService()
            if (session?.id !== data.sessionId) throw uiProblems.frameRevoked
            const signal = appUiSignal(request)
            const app = await activeAppUi(data, signal)
            const permissions = await authorizeAppUi(session.id, app, signal)
            const presentation = data.native ? resolveNativePresentation(app) : undefined
            if (data.native && !presentation) throw uiProblems.missing
            return {
                ok: true,
                ...(await appUiFrameSource(app, session.id, session.expiresAt, origin, signal)),
                ...(presentation && {
                    native: {
                        presentation,
                        operations: await authorizedNativeOperations(
                            app,
                            presentation,
                            permissions,
                            signal,
                        ),
                    },
                }),
            }
        } catch (error) {
            const problem = error instanceof AppRuntimeProblem ? error : uiProblems.unavailable
            return { ok: false, problem: problem.document() }
        }
    })

export const renewAppUiAssetsHandler = createServerFn({ method: 'POST' })
    .validator((input: unknown) => appUiFrameProof.parse(input))
    .handler(async ({ data }) => {
        setResponseHeader('Cache-Control', 'private, no-store')
        try {
            const request = getRequest()
            const origin = getPublicOrigin()
            if (!appUiEnabled() || !origin || request.headers.get('origin') !== origin) return false
            const session = await getCurrentSessionService()
            if (!session) return false
            return await renewAppUiAssetLease(
                data.frameToken,
                data,
                session.id,
                origin,
                appUiSignal(request),
            )
        } catch {
            return false
        }
    })
