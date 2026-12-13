import '@tanstack/react-start/server-only'
import { createHmac, randomBytes } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { UPSTREAM_FAILOVER_DEFAULTS } from '@/config/upstream-pools.config.ts'
import { appRuntimeOwnedProxyHosts, hostDomains, proxyHosts } from '@/db/schema.ts'
import { resolveAppExtensions } from '@/lib/AppUi/extensions.ts'
import {
    HOST_POOL_EDITOR,
    type HostPoolBinding,
    type HostPoolPreviewInput,
    type HostPoolSaveInput,
    type HostPoolSnapshot,
} from '@/lib/AppUi/host-pool-editor.ts'
import { proxyUpstreamPoolSchema } from '@/lib/ProxyRuntime/upstreamPool.ts'
import { validateCertificateAssignmentInTransaction } from '@/server/Admin/CertificateManagement/certificates.service.ts'
import { assertDiscoveryHostEditable } from '@/server/Admin/DockerDiscovery/discovery-storage.server.ts'
import {
    loadProxyHostForUpdate,
    toProxyHostSummary,
    updateProxyHostInTransaction,
} from '@/server/Admin/ProxyHostManagement/proxy-hosts.mutations.server.ts'
import { proxyHostSummaryColumns } from '@/server/Admin/ProxyHostManagement/proxy-hosts.storage.server.ts'
import { normalizeUpstreamTlsSettings } from '@/server/Admin/ProxyHostManagement/upstream-tls.service.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    claimProxyHostPool,
    readProxyHostPoolControl,
    releaseProxyHostPool,
} from '@/server/Admin/ProxyHostManagement/proxy-host-pool-ownership.server.ts'
import { appendAuditEventInTransactionService } from '@/server/Audit/audit.service.ts'
import { lockProxyRuntimeSettings } from '@/server/ProxyRuntime/proxy-runtime-settings.ts'
import { readProxyRuntimeSnapshot } from '@/server/ProxyRuntime/proxy-runtime-data.ts'
import { reconcileProxyConfigurationWithAudit } from '@/server/ProxyRuntime/proxy-runtime.service.ts'
import {
    qualifyAppRuntimePermission,
    readAppUiActorInTransaction,
    readHostRecoveryActorInTransaction,
    readAppUiPrincipalInTransaction,
    requireAppRuntimeAuthorization,
} from '../authority.server.ts'
import { appProxyHostRevision, readHosts } from '../hosts.server.ts'
import { AppRuntimeProblem } from '../problem.ts'
import { appRuntimeTransaction } from '../services.server.ts'
import { activeAppUi } from './access.server.ts'
import { uiProblems } from './transport.server.ts'

// A restarted server discards outstanding previews. Each token binds an authorized session and exact draft.
const previewSecret = randomBytes(32)
const conflictingHost = new AppRuntimeProblem(409, 'configurationConflict', 'Proxy host changed.')
const invalidPool = new AppRuntimeProblem(422, 'invalidPool', 'The upstream pool is invalid.')
const privateProbe = new AppRuntimeProblem(
    422,
    'privateProbeTargets',
    'Review the active health check before adding destinations.',
)

async function withPoolEditor<T>(
    sessionId: string,
    binding: HostPoolBinding,
    signal: AbortSignal,
    operation: (
        transaction: AuthTransaction,
        actor: Awaited<ReturnType<typeof readAppUiActorInTransaction>>['actor'],
    ) => Promise<T>,
    getApp: typeof activeAppUi,
) {
    const app = await getApp(binding, signal)
    if (
        app.appId !== HOST_POOL_EDITOR.appId ||
        app.installationId !== binding.installationId ||
        app.generation !== binding.generation ||
        !resolveAppExtensions(app)?.hostActions.some(
            (action) =>
                action.id === HOST_POOL_EDITOR.actionId &&
                action.route === HOST_POOL_EDITOR.route &&
                action.permission === HOST_POOL_EDITOR.permission,
        )
    )
        throw uiProblems.forbidden
    return appRuntimeTransaction(signal, async (transaction) => {
        const subject = await readAppUiActorInTransaction(transaction, sessionId)
        const principal = await readAppUiPrincipalInTransaction(transaction, app, subject, true)
        if (
            !principal.appPermissions.includes(
                qualifyAppRuntimePermission(app.appId, HOST_POOL_EDITOR.permission),
            )
        )
            throw uiProblems.forbidden
        requireAppRuntimeAuthorization(principal, readHosts, binding.hostId, [
            PERMISSIONS.PROXY_HOSTS_VIEW,
            PERMISSIONS.PROXY_HOSTS_UPDATE,
        ])
        const result = await operation(transaction, subject.actor)
        if (principal.expiresAt.getTime() <= Date.now()) throw uiProblems.frameRevoked
        return result
    })
}

async function currentPool(
    transaction: AuthTransaction,
    hostId: string,
    write: boolean,
    installationId?: string,
) {
    if (write) await lockProxyRuntimeSettings(transaction)
    await assertDiscoveryHostEditable(transaction, hostId)
    const row = write
        ? await loadProxyHostForUpdate(transaction, hostId)
        : (
              await transaction
                  .select(proxyHostSummaryColumns)
                  .from(proxyHosts)
                  .where(eq(proxyHosts.id, hostId))
                  .limit(1)
          )[0]
    if (!row) throw uiProblems.missing
    const [otherApp] = await transaction
        .select({ id: appRuntimeOwnedProxyHosts.proxyHostId })
        .from(appRuntimeOwnedProxyHosts)
        .where(eq(appRuntimeOwnedProxyHosts.proxyHostId, hostId))
        .limit(1)
    if (otherApp) throw uiProblems.forbidden
    const domains = (
        await transaction
            .select({ domain: hostDomains.domain })
            .from(hostDomains)
            .where(eq(hostDomains.proxyHostId, hostId))
            .orderBy(asc(hostDomains.domain))
    ).map(({ domain }) => domain)
    if (domains.length === 0) throw uiProblems.missing
    const summary = toProxyHostSummary(row, domains)
    const control = await readProxyHostPoolControl(transaction, hostId)
    const claim = control?.installationId ? { installationId: control.installationId } : null
    if (installationId && claim && claim.installationId !== installationId)
        throw uiProblems.forbidden
    // A return followed by a new claim is a different decision, even for an identical pool.
    const revision = createHmac('sha256', previewSecret)
        .update(
            JSON.stringify(['pool-state-v1', appProxyHostRevision(summary), control?.id ?? null]),
        )
        .digest('hex')
    return { row, summary, revision, claim }
}

function reviewedUpdate(
    current: Awaited<ReturnType<typeof currentPool>>,
    selection: HostPoolPreviewInput,
) {
    if (current.revision !== selection.revision) throw conflictingHost
    const { policy, members } = selection
    const parsed = proxyUpstreamPoolSchema.safeParse({
        policy,
        members,
        failover: current.row.upstreamPool?.failover,
    })
    if (!parsed.success) throw invalidPool
    const savedPool = current.row.upstreamPool
    const active = savedPool?.failover?.active
    if (active && active.path !== UPSTREAM_FAILOVER_DEFAULTS.active.path) {
        // Hosts and ports are canonical in the stored pool and in the reviewed draft.
        // Never send a custom probe path (including any query) to a new destination.
        const existing = new Set(
            savedPool.members.map(({ host, port }) => JSON.stringify([host, port])),
        )
        if (
            parsed.data.members.some(
                ({ host, port }) => !existing.has(JSON.stringify([host, port])),
            )
        )
            throw privateProbe
    }
    const primary = parsed.data.members[0]!
    const input = {
        proxyHostId: current.row.id,
        domains: current.summary.domains,
        enabled: current.row.enabled,
        forwardScheme: current.row.forwardScheme,
        forwardHost: primary.host,
        forwardPort: primary.port,
        upstreamPool: parsed.data,
    }
    const changed =
        !savedPool ||
        savedPool.policy !== parsed.data.policy ||
        savedPool.members.length !== parsed.data.members.length ||
        savedPool.members.some(
            ({ host, port }, index) =>
                host !== parsed.data.members[index]?.host ||
                port !== parsed.data.members[index]?.port,
        )
    if (changed) normalizeUpstreamTlsSettings(input, current.row)
    return { update: input, changed }
}

function reviewedToken(sessionId: string, input: HostPoolPreviewInput): string {
    return createHmac('sha256', previewSecret)
        .update(
            JSON.stringify([
                'pool-edit-v1',
                sessionId,
                input.installationId,
                input.generation,
                input.hostId,
                input.revision,
                input.policy,
                input.members.map(({ host, port }) => [host, port]),
            ]),
        )
        .digest('hex')
}

async function recordPoolTransfer(
    transaction: AuthTransaction,
    actorUserId: string,
    hostId: string,
) {
    await appendAuditEventInTransactionService(transaction, {
        actorUserId,
        actorKind: 'user',
        action: 'update',
        resource: 'proxy-host',
        targetId: hostId,
        result: 'success',
        metadata: { changedFields: ['upstream'] },
    })
}

/** Only a human with ordinary host update rights can return management. An offline
 * or removed app cannot supply credentials, veto the return or see this proof. */
async function manualTransfer(
    sessionId: string,
    hostId: string,
    signal: AbortSignal,
    confirmation?: string,
) {
    return appRuntimeTransaction(signal, async (transaction) => {
        const { actor, session } = await readHostRecoveryActorInTransaction(transaction, sessionId)
        if (
            !actor.permissions.includes(PERMISSIONS.PROXY_HOSTS_VIEW) ||
            !actor.permissions.includes(PERMISSIONS.PROXY_HOSTS_UPDATE)
        )
            throw uiProblems.forbidden
        const current = await currentPool(transaction, hostId, confirmation !== undefined)
        if (!current.claim) throw conflictingHost
        const proof = createHmac('sha256', previewSecret)
            .update(JSON.stringify(['pool-return-v1', sessionId, hostId, current.revision]))
            .digest('hex')
        if (confirmation !== undefined) {
            if (confirmation !== proof) throw conflictingHost
            await releaseProxyHostPool(transaction, hostId, current.claim.installationId)
            await recordPoolTransfer(transaction, actor.id, hostId)
        }
        if (session.expiresAt.getTime() <= Date.now()) throw uiProblems.frameRevoked
        return { confirmation: proof, domains: current.summary.domains }
    })
}

export function createHostPoolEditor({
    getApp = activeAppUi,
    reconcile = reconcileProxyConfigurationWithAudit,
} = {}) {
    return {
        previewReturn(sessionId: string, hostId: string, signal: AbortSignal) {
            return manualTransfer(sessionId, hostId, signal)
        },
        async returnToPlatform(
            sessionId: string,
            hostId: string,
            confirmation: string,
            signal: AbortSignal,
        ) {
            await manualTransfer(sessionId, hostId, signal, confirmation)
            return true
        },
        load(sessionId: string, binding: HostPoolBinding, signal: AbortSignal) {
            return withPoolEditor(
                sessionId,
                binding,
                signal,
                async (transaction): Promise<HostPoolSnapshot> => {
                    const { row, revision } = await currentPool(
                        transaction,
                        binding.hostId,
                        false,
                        binding.installationId,
                    )
                    return {
                        revision,
                        pool: row.upstreamPool
                            ? { policy: row.upstreamPool.policy, members: row.upstreamPool.members }
                            : null,
                        primary: { host: row.forwardHost, port: row.forwardPort },
                    }
                },
                getApp,
            )
        },
        preview(sessionId: string, input: HostPoolPreviewInput, signal: AbortSignal) {
            return withPoolEditor(
                sessionId,
                input,
                signal,
                async (transaction) => {
                    const current = await currentPool(
                        transaction,
                        input.hostId,
                        false,
                        input.installationId,
                    )
                    const { update, changed } = reviewedUpdate(current, input)
                    if (changed)
                        await validateCertificateAssignmentInTransaction(
                            transaction,
                            current.row.certificateId,
                            current.row.forceHttps,
                            update.domains,
                            false,
                        )
                    return {
                        takesOwnership: current.claim === null,
                        policy: update.upstreamPool.policy,
                        members: update.upstreamPool.members,
                        confirmation: reviewedToken(sessionId, input),
                    }
                },
                getApp,
            )
        },
        async save(sessionId: string, input: HostPoolSaveInput, signal: AbortSignal) {
            const actorId = await withPoolEditor(
                sessionId,
                input,
                signal,
                async (transaction, actor) => {
                    if (input.confirmation !== reviewedToken(sessionId, input))
                        throw conflictingHost
                    const current = await currentPool(
                        transaction,
                        input.hostId,
                        true,
                        input.installationId,
                    )
                    const { update, changed } = reviewedUpdate(current, input)
                    if (input.takeOwnership !== (current.claim === null)) throw conflictingHost
                    if (changed) {
                        await updateProxyHostInTransaction(
                            transaction,
                            actor.id,
                            update,
                            undefined,
                            input.installationId,
                        )
                        await readProxyRuntimeSnapshot(transaction)
                    }
                    if (!current.claim) {
                        await claimProxyHostPool(transaction, input.hostId, input.installationId)
                        await recordPoolTransfer(transaction, actor.id, input.hostId)
                    }
                    return changed ? actor.id : null
                },
                getApp,
            )
            if (actorId === null) return 'unchanged' as const
            // The desired state is committed. A disconnected request must not cancel
            // reconciliation or its audit, or report a committed save as failed.
            const reconciliation = Promise.resolve()
                .then(() => reconcile(actorId))
                .catch(() => 'pending' as const)
            if (signal.aborted) return 'pending' as const
            const aborted = Promise.withResolvers<'pending'>()
            const onAbort = () => aborted.resolve('pending')
            signal.addEventListener('abort', onAbort, { once: true })
            try {
                return await Promise.race([reconciliation, aborted.promise])
            } finally {
                signal.removeEventListener('abort', onAbort)
            }
        },
    }
}

export const hostPoolEditor = createHostPoolEditor()
