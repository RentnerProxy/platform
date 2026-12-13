import { expect, spyOn, test } from 'bun:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import {
    appRuntimeInstallations,
    appRuntimeOwnedProxyHosts,
    appRuntimeEvents,
    appRuntimeGenerations,
    appRuntimeGrants,
    appRuntimeRolePermissions,
    auditEvents,
    certificates,
    hostDomains,
    permissions,
    proxyHosts,
    rolePermissions,
    roles,
    sessions,
    systemSettings,
    userRoles,
    users,
} from '@/db/schema.ts'
import { HOST_POOL_EDITOR, hostPoolEditorPreview } from '@/lib/AppUi/host-pool-editor.ts'
import { readHosts } from '@/server/AppRuntime/hosts.server.ts'
import {
    activateAppRuntimeGenerationInTransaction,
    registerAppRuntimeGenerationInTransaction,
    replaceAppRuntimeGrantsInTransaction,
    setAppRuntimeRolePermissionInTransaction,
} from '@/server/AppRuntime/lifecycle.server.ts'
import { createHostPoolEditor } from '@/server/AppRuntime/ui/host-pool-editor.server.ts'
import type { NativeAppUi } from '@/server/AppRuntime/ui/transport.server.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import { createOpaqueToken, hashOpaqueToken } from '@/server/Auth/Core/tokens.server.ts'
import * as controllerCertificates from '@/server/Controller/certificates.server.ts'
import { getDatabaseUrl } from '@/server/env.server.ts'

const integrationTest =
    process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' && getDatabaseUrl() !== null
        ? test
        : test.skip

async function expectRejection(run: Promise<unknown>, code: string) {
    const error = await run.then(
        () => null,
        (reason: unknown) => reason,
    )
    expect(error).toMatchObject({ code })
}

const failover = {
    active: {
        path: '/health?proof=private-marker',
        intervalSeconds: 30,
        timeoutSeconds: 3,
        fails: 2,
        passes: 1,
        expectedStatus: 200,
    },
    passive: { failDurationSeconds: 30, maxFails: 2 },
    retries: { maxRetries: 3, tryDurationSeconds: 3, tryIntervalMilliseconds: 300 },
}
const savedPool = {
    policy: 'first',
    members: [
        { host: 'primary.internal', port: 443 },
        { host: 'backup.internal', port: 443 },
    ],
    failover,
}

test('the preview contract accepts only the members and policy of a specific host revision', () => {
    const input = {
        installationId: 'fixture',
        generation: 1,
        hostId: crypto.randomUUID(),
        revision: 'a'.repeat(64),
        policy: 'first',
        members: [{ host: 'BACKUP.internal.', port: 443 }],
    }
    expect(hostPoolEditorPreview.parse(input).members).toEqual([
        { host: 'backup.internal', port: 443 },
    ])
    for (const extra of [
        { failover },
        { forwardScheme: 'http' },
        { verifyUpstreamTls: false },
        { domains: ['other.test'] },
    ]) {
        expect(hostPoolEditorPreview.safeParse({ ...input, ...extra }).success).toBe(false)
    }
})

integrationTest(
    'a pool edit requires live UI, platform and host grants and retains failover and TLS',
    async () => {
        const db = getAuthDatabase()
        const hostId = crypto.randomUUID()
        const foreignId = crypto.randomUUID()
        const userId = crypto.randomUUID()
        const certificateId = crypto.randomUUID()
        const sessionId = crypto.randomUUID()
        const roleId = crypto.randomUUID()
        const installationId = crypto.randomUUID()
        const identity = {
            appId: HOST_POOL_EDITOR.appId,
            installationId,
            uid: 42_619,
            generation: 1,
        }
        const binding = { installationId, generation: 1, hostId }
        const leaseExpiresAt = new Date(Date.now() + 60_000)
        const registered: NativeAppUi = {
            ...identity,
            name: 'Load Balancer',
            archiveSha256: 'a'.repeat(64),
            entrypoint: 'ui/index.html',
            slots: [],
            routes: ['edit'],
            dialogs: [],
            events: [],
            permissionKeys: [HOST_POOL_EDITOR.permission],
            extensions: {
                version: '1.0.0',
                extensions: [
                    {
                        target: 'proxyHosts.table.rowAction',
                        id: HOST_POOL_EDITOR.actionId,
                        title: 'Edit pool',
                        permission: HOST_POOL_EDITOR.permission,
                        entry: HOST_POOL_EDITOR.route,
                    },
                ],
            },
        }
        const editor = createHostPoolEditor({
            getApp: () => Promise.resolve(registered),
            reconcile: () => Promise.resolve('applied'),
        })
        const signal = new AbortController().signal
        const platformPermissions = [
            PERMISSIONS.APP_ACCESS,
            PERMISSIONS.PROXY_HOSTS_VIEW,
            PERMISSIONS.PROXY_HOSTS_UPDATE,
        ]
        const domain = `pool-${hostId}.test`
        try {
            const updatePermissionId = await db.transaction(async (transaction) => {
                await registerAppRuntimeGenerationInTransaction(transaction, {
                    identity,
                    leaseExpiresAt,
                    capabilities: [readHosts],
                    permissionKeys: [HOST_POOL_EDITOR.permission],
                    hasUi: true,
                })
                await activateAppRuntimeGenerationInTransaction(
                    transaction,
                    identity,
                    leaseExpiresAt,
                )
                await replaceAppRuntimeGrantsInTransaction(transaction, identity, [
                    { capability: readHosts, resourceId: hostId, allowService: false },
                ])
                await transaction.insert(proxyHosts).values([
                    {
                        id: hostId,
                        forwardScheme: 'https',
                        forwardHost: 'primary.internal',
                        forwardPort: 443,
                        enabled: true,
                        upstreamTlsServerName: 'backend.internal',
                        verifyUpstreamTls: true,
                        upstreamPool: sql`${JSON.stringify(savedPool)}::text::jsonb`,
                    },
                    {
                        id: foreignId,
                        forwardScheme: 'http',
                        forwardHost: 'foreign.internal',
                        forwardPort: 80,
                        enabled: true,
                    },
                ])
                await transaction.insert(hostDomains).values([
                    { proxyHostId: hostId, domain },
                    { proxyHostId: foreignId, domain: `pool-${foreignId}.test` },
                ])
                await transaction.insert(users).values({
                    id: userId,
                    displayName: 'Pool Tester',
                    email: `${userId}@integration.invalid`,
                    status: 'active',
                })
                await transaction
                    .insert(roles)
                    .values({ id: roleId, key: roleId, name: 'Pool Tester' })
                await transaction.insert(userRoles).values({ userId, roleId })
                await transaction.insert(sessions).values({
                    id: sessionId,
                    userId,
                    oidcProof: null,
                    expiresAt: leaseExpiresAt,
                    tokenHash: await hashOpaqueToken(createOpaqueToken()),
                })
                await transaction
                    .insert(permissions)
                    .values(platformPermissions.map((key) => ({ key, name: key })))
                    .onConflictDoNothing()
                const keys = await transaction
                    .select()
                    .from(permissions)
                    .where(inArray(permissions.key, platformPermissions))
                await transaction
                    .insert(rolePermissions)
                    .values(
                        keys
                            .filter(({ key }) => key !== PERMISSIONS.PROXY_HOSTS_UPDATE)
                            .map(({ id }) => ({ roleId, permissionId: id })),
                    )
                return keys.find(({ key }) => key === PERMISSIONS.PROXY_HOSTS_UPDATE)!.id
            })

            await expectRejection(editor.load(sessionId, binding, signal), 'forbidden')
            await db.transaction((transaction) =>
                setAppRuntimeRolePermissionInTransaction(
                    transaction,
                    identity,
                    roleId,
                    HOST_POOL_EDITOR.permission,
                    true,
                ),
            )
            await expectRejection(editor.load(sessionId, binding, signal), 'forbidden')
            await expectRejection(editor.previewReturn(sessionId, hostId, signal), 'scopeDenied')
            await db.insert(rolePermissions).values({ roleId, permissionId: updatePermissionId })
            await expectRejection(
                editor.load(sessionId, { ...binding, hostId: foreignId }, signal),
                'forbidden',
            )
            await expectRejection(
                editor.load(sessionId, { ...binding, generation: 2 }, signal),
                'scopeDenied',
            )
            const impostor = createHostPoolEditor({
                getApp: () => Promise.resolve({ ...registered, appId: 'fixture.impostor' }),
            })
            await expectRejection(impostor.load(sessionId, binding, signal), 'scopeDenied')

            const view = await editor.load(sessionId, binding, signal)
            expect(view.pool).toEqual({ policy: 'first', members: savedPool.members })
            expect(JSON.stringify(view)).not.toContain('private-marker')
            expect(JSON.stringify(view)).not.toContain('backend.internal')
            const input = {
                ...binding,
                revision: view.revision,
                policy: 'round_robin' as const,
                members: savedPool.members.toReversed(),
            }
            await expectRejection(
                editor.preview(
                    sessionId,
                    {
                        ...input,
                        members: [...input.members, { host: 'new.internal', port: 443 }],
                    },
                    signal,
                ),
                'privateProbeTargets',
            )
            await expectRejection(
                editor.preview(
                    sessionId,
                    {
                        ...input,
                        members: [{ host: input.members[0]!.host, port: 8443 }],
                    },
                    signal,
                ),
                'privateProbeTargets',
            )
            const removal = await editor.preview(
                sessionId,
                { ...input, members: [input.members[0]!] },
                signal,
            )
            expect(removal.members).toEqual([input.members[0]!])
            const preview = await editor.preview(sessionId, input, signal)
            expect(preview.members).toEqual(input.members)
            expect(preview.takesOwnership).toBe(true)
            await expectRejection(
                editor.save(
                    sessionId,
                    { ...input, takeOwnership: false, confirmation: preview.confirmation },
                    signal,
                ),
                'configurationConflict',
            )
            expect(JSON.stringify(preview)).not.toContain('private-marker')
            await db.transaction((transaction) =>
                replaceAppRuntimeGrantsInTransaction(transaction, identity, []),
            )
            await expectRejection(
                editor.save(
                    sessionId,
                    { ...input, takeOwnership: true, confirmation: preview.confirmation },
                    signal,
                ),
                'forbidden',
            )
            await db.transaction((transaction) =>
                replaceAppRuntimeGrantsInTransaction(transaction, identity, [
                    { capability: readHosts, resourceId: hostId, allowService: false },
                ]),
            )
            await expectRejection(
                editor.save(
                    sessionId,
                    {
                        ...input,
                        policy: 'first',
                        takeOwnership: true,
                        confirmation: preview.confirmation,
                    },
                    signal,
                ),
                'configurationConflict',
            )
            const disconnected = new AbortController()
            const finishing = Promise.withResolvers<'applied'>()
            const started = Promise.withResolvers<'reconciling'>()
            const slowEditor = createHostPoolEditor({
                getApp: () => Promise.resolve(registered),
                reconcile: (actorId) => {
                    expect(actorId).toBe(userId)
                    disconnected.abort()
                    started.resolve('reconciling')
                    return finishing.promise
                },
            })
            const saving = slowEditor.save(
                sessionId,
                { ...input, takeOwnership: true, confirmation: preview.confirmation },
                disconnected.signal,
            )
            try {
                expect(await Promise.race([started.promise, saving])).toBe('reconciling')
                expect(await Promise.race([saving, Bun.sleep(500).then(() => 'hung')])).toBe(
                    'pending',
                )
            } finally {
                finishing.resolve('applied')
            }
            await expectRejection(
                editor.save(
                    sessionId,
                    { ...input, takeOwnership: true, confirmation: preview.confirmation },
                    signal,
                ),
                'configurationConflict',
            )
            const [host] = await db.select().from(proxyHosts).where(eq(proxyHosts.id, hostId))
            expect(host).toMatchObject({
                forwardHost: 'backup.internal',
                forwardPort: 443,
                forwardScheme: 'https',
                enabled: true,
                verifyUpstreamTls: true,
                upstreamTlsServerName: 'backend.internal',
                upstreamPool: { policy: 'round_robin', members: input.members, failover },
            })
            expect(
                await db
                    .select({ domain: hostDomains.domain })
                    .from(hostDomains)
                    .where(eq(hostDomains.proxyHostId, hostId)),
            ).toEqual([{ domain }])
            const owned = await editor.load(sessionId, binding, signal)
            expect(
                (await editor.preview(sessionId, { ...input, revision: owned.revision }, signal))
                    .takesOwnership,
            ).toBe(false)
            // Use a separate editor whose app lookup cannot work while the app is offline.
            const offline = createHostPoolEditor({
                getApp: () => Promise.reject(new Error('offline')),
            })
            const firstReturn = await offline.previewReturn(sessionId, hostId, signal)
            expect(firstReturn.domains).toEqual([domain])
            await expectRejection(
                offline.returnToPlatform(sessionId, hostId, preview.confirmation, signal),
                'configurationConflict',
            )
            expect(
                await offline.returnToPlatform(sessionId, hostId, firstReturn.confirmation, signal),
            ).toBe(true)
            await db.insert(certificates).values({
                id: certificateId,
                name: 'Pool editor certificate',
                source: 'manual',
            })
            await db.update(proxyHosts).set({ certificateId }).where(eq(proxyHosts.id, hostId))
            const readCertificate = spyOn(
                controllerCertificates,
                'getControllerCertificate',
            ).mockResolvedValue({
                id: certificateId,
                source: 'manual',
                environment: null,
                domains: [domain],
                status: 'valid',
                operation: 'idle',
                issuedAt: '2020-01-01T00:00:00.000Z',
                expiresAt: '2021-01-01T00:00:00.000Z',
                issuer: 'Fixture CA',
                fingerprint: 'sha256:' + 'a'.repeat(64),
                lastErrorCode: null,
                updatedAt: '2021-01-01T00:00:00.000Z',
            })
            const confirm = await (async () => {
                try {
                    const samePool = {
                        ...input,
                        revision: (await editor.load(sessionId, binding, signal)).revision,
                    }
                    await expectRejection(
                        editor.preview(sessionId, { ...samePool, policy: 'first' }, signal),
                        'certificate_expired',
                    )
                    expect(readCertificate).toHaveBeenCalledTimes(1)
                    const takeover = await editor.preview(sessionId, samePool, signal)
                    expect(takeover.takesOwnership).toBe(true)
                    const approved = {
                        ...samePool,
                        takeOwnership: true,
                        confirmation: takeover.confirmation,
                    }
                    expect(await editor.save(sessionId, approved, signal)).toBe('unchanged')
                    expect(readCertificate).toHaveBeenCalledTimes(1)
                    return approved
                } finally {
                    readCertificate.mockRestore()
                    await db
                        .update(proxyHosts)
                        .set({ certificateId: null })
                        .where(eq(proxyHosts.id, hostId))
                }
            })()
            await expectRejection(
                offline.returnToPlatform(sessionId, hostId, firstReturn.confirmation, signal),
                'configurationConflict',
            )
            const [appAccess] = await db
                .select({ id: permissions.id })
                .from(permissions)
                .where(eq(permissions.key, PERMISSIONS.APP_ACCESS))
            if (!appAccess) throw new Error('Missing app permission')
            await db
                .delete(rolePermissions)
                .where(
                    and(
                        eq(rolePermissions.roleId, roleId),
                        eq(rolePermissions.permissionId, appAccess.id),
                    ),
                )
            await expectRejection(editor.load(sessionId, binding, signal), 'unauthorized')
            const secondReturn = await offline.previewReturn(sessionId, hostId, signal)
            expect(
                await offline.returnToPlatform(
                    sessionId,
                    hostId,
                    secondReturn.confirmation,
                    signal,
                ),
            ).toBe(true)
            await db.insert(rolePermissions).values({ roleId, permissionId: appAccess.id })
            await expectRejection(editor.save(sessionId, confirm, signal), 'configurationConflict')
            const [after] = await db.select().from(proxyHosts).where(eq(proxyHosts.id, hostId))
            if (!host) throw new Error('Missing pool host')
            expect(after).toEqual(host)
            await db
                .insert(appRuntimeOwnedProxyHosts)
                .values({ installationId, hostId: 'managed-host', proxyHostId: hostId })
            await expectRejection(editor.load(sessionId, binding, signal), 'scopeDenied')
        } finally {
            await db.transaction(async (transaction) => {
                await transaction.delete(auditEvents).where(eq(auditEvents.actorUserId, userId))
                await transaction
                    .delete(systemSettings)
                    .where(eq(systemSettings.key, 'proxy_upstream_pool_owner_v1:' + hostId))
                await transaction
                    .delete(proxyHosts)
                    .where(inArray(proxyHosts.id, [hostId, foreignId]))
                await transaction.delete(certificates).where(eq(certificates.id, certificateId))
                await transaction
                    .delete(appRuntimeEvents)
                    .where(eq(appRuntimeEvents.installationId, installationId))
                await transaction
                    .delete(appRuntimeGrants)
                    .where(eq(appRuntimeGrants.installationId, installationId))
                await transaction
                    .delete(appRuntimeRolePermissions)
                    .where(eq(appRuntimeRolePermissions.installationId, installationId))
                await transaction
                    .delete(appRuntimeGenerations)
                    .where(eq(appRuntimeGenerations.installationId, installationId))
                await transaction
                    .delete(appRuntimeInstallations)
                    .where(eq(appRuntimeInstallations.id, installationId))
                await transaction.delete(users).where(eq(users.id, userId))
                await transaction.delete(roles).where(eq(roles.id, roleId))
            })
        }
    },
)
