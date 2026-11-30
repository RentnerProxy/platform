import { expect, test } from 'bun:test'
import { and, eq, inArray, sql } from 'drizzle-orm'

import { LEGACY_HANDOFF_LIMITS } from '@/config/legacy-handoff.config.ts'
import {
    appRuntimeGenerations,
    appRuntimeGrants,
    appRuntimeInstallations,
    auditEvents,
    legacyFeatureHandoffParts,
    legacyFeatureHandoffRefusals,
    legacyFeatureHandoffRequests,
    legacyFeatureHandoffs,
} from '@/db/schema.ts'
import { APP_RUNTIME_SUPPORT_CAPABILITIES } from '@/server/AppRuntime/authority-policy.server.ts'
import type { AppRuntimeJsonValue } from '@/server/AppRuntime/Types/authority.types.ts'
import type { LegacyFeatureHandoffSources } from '@/server/LegacyHandoff/Types/legacy-handoff-api.types.ts'
import type {
    LegacyFeatureDomain,
    LegacyFeatureHandoffSource,
} from '@/server/LegacyHandoff/Types/legacy-handoff.types.ts'

const integrationEnabled =
    process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' && Boolean(process.env.DATABASE_URL)
const integrationTest = integrationEnabled ? test : test.skip
// Each test imports the gateway cold and makes dozens of round trips; Bun's 5 s default is tight.
const handoffTestTimeoutMs = 20_000

interface Identity {
    readonly appId: string
    readonly installationId: string
    readonly generation: number
    readonly uid: number
}

interface Reply {
    readonly status: number
    readonly body: unknown
}

/** A synthetic built-in feature: its records stay until the committed handoff retires them. */
function featureSource(domain: LegacyFeatureDomain, records: AppRuntimeJsonValue[]) {
    const state = { exports: 0, retirements: 0, restores: 0, records }
    const source: LegacyFeatureHandoffSource = {
        domain,
        inspect: () => Promise.resolve({ configured: true, references: state.records.length }),
        export: async (_transaction, emit) => {
            state.exports += 1
            for (const record of state.records) {
                // oxlint-disable-next-line no-await-in-loop -- Parts are emitted in order.
                await emit(record)
            }
        },
        retire: () => {
            state.retirements += 1
            state.records = []
            return Promise.resolve()
        },
        restore: () => {
            state.restores += 1
            return Promise.resolve()
        },
    }
    return { source, state }
}

const leaseExpiresAt = () => new Date(Date.now() + 60_000).toISOString()
const route = (domain: string, suffix = '') => '/platform/v1/legacy-handoffs/' + domain + suffix

const providerGrant = (profile: LegacyFeatureDomain, allowService = true) => ({
    capability: APP_RUNTIME_SUPPORT_CAPABILITIES.provider,
    resourceId: profile,
    allowService,
})

async function createHarness(domains: readonly LegacyFeatureDomain[], encryptionFill: number) {
    const { db } = await import('@/db/index.ts')
    const { createAppRuntimeGateway } = await import('@/server/AppRuntime/gateway.server.ts')
    const { manageAppRuntime } = await import('@/server/AppRuntime/management.server.ts')
    const { executeAppRuntimeCall } = await import('@/server/AppRuntime/services.server.ts')

    // Refuse a shared database instead of taking over another run's handoffs.
    const held = await db
        .select({ domain: legacyFeatureHandoffs.domain })
        .from(legacyFeatureHandoffs)
        .where(inArray(legacyFeatureHandoffs.domain, [...domains]))
    if (held.length > 0)
        throw new Error('Another handoff holds a test domain; use an isolated database.')

    const originalKey = process.env.APP_ENCRYPTION_KEY
    process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, encryptionFill).toString('base64')
    const token = 'legacy-handoff-api-bridge'
    const shutdown = new AbortController()
    const identities: Identity[] = []
    const uidBase = 20_000 + Math.floor(Math.random() * 39_000)

    const gatewayFor = (sources: LegacyFeatureHandoffSources) =>
        createAppRuntimeGateway(
            token,
            shutdown.signal,
            (call) => executeAppRuntimeCall(call, sources),
            manageAppRuntime,
        )
    const send = async (
        gateway: ReturnType<typeof gatewayFor>,
        target: Identity,
        path: string,
        {
            body,
            key,
            method = body === undefined ? 'GET' : 'POST',
        }: {
            body?: unknown
            key?: string
            method?: 'GET' | 'POST'
        } = {},
    ): Promise<Reply> => {
        const response = await gateway(
            new Request('http://app-api' + path, {
                method,
                headers: {
                    Authorization: 'Bearer ' + token,
                    'X-App-Installation': target.installationId,
                    'X-App-Generation': String(target.generation),
                    'X-RentnerProxy-App-Uid': String(target.uid),
                    'X-RentnerProxy-App-Id': target.appId,
                    ...(key !== undefined && { 'Idempotency-Key': key }),
                    ...(body !== undefined && { 'Content-Type': 'application/json' }),
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            }),
        )
        const text = await response.text()
        return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null }
    }

    const handoffApi = (sources: LegacyFeatureHandoffSources) => {
        const gateway = gatewayFor(sources)
        return {
            status: (target: Identity, domain: string) => send(gateway, target, route(domain)),
            context: (target: Identity) => send(gateway, target, '/platform/v1/context'),
            begin: (target: Identity, domain: string, key = 'begin-1') =>
                send(gateway, target, route(domain, '/begin'), { key, method: 'POST' }),
            part: (target: Identity, domain: string, sequence: unknown, digest?: string) =>
                send(gateway, target, route(domain, '/parts'), { body: { digest, sequence } }),
            commit: (target: Identity, domain: string, digest: string, key = 'commit-1') =>
                send(gateway, target, route(domain, '/commit'), { body: { digest }, key }),
            abort: (target: Identity, domain: string, body: unknown, key = 'abort-1') =>
                send(gateway, target, route(domain, '/abort'), { body, key }),
        }
    }

    /**
     * Serve the gateway on a real socket, as the broker reaches it, and keep every call's outcome
     * so a test can wait until a transaction finished after its client went away.
     */
    const listen = (sources: LegacyFeatureHandoffSources) => {
        const settled: Promise<unknown>[] = []
        const gateway = createAppRuntimeGateway(token, shutdown.signal, (call) => {
            const result = executeAppRuntimeCall(call, sources)
            settled.push(result.catch(() => undefined))
            return result
        })
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: gateway })
        const beginOverSocket = async (target: Identity, domain: string, key: string) => {
            const socket = await Bun.connect({
                hostname: '127.0.0.1',
                port: server.port!,
                socket: { data: () => undefined },
            })
            socket.write(
                [
                    `POST ${route(domain, '/begin')} HTTP/1.1`,
                    'Host: app-api',
                    'Authorization: Bearer ' + token,
                    'X-App-Installation: ' + target.installationId,
                    'X-App-Generation: ' + target.generation,
                    'X-RentnerProxy-App-Uid: ' + target.uid,
                    'X-RentnerProxy-App-Id: ' + target.appId,
                    'Idempotency-Key: ' + key,
                    'Content-Length: 0',
                    '',
                    '',
                ].join('\r\n'),
            )
            return socket
        }
        return { server, settled, beginOverSocket }
    }

    const controlGateway = gatewayFor({})
    const controlReply = (action: string, target: Identity, fields: object = {}) =>
        send(controlGateway, target, '/internal/v1/app-generations/' + action, {
            body: { identity: target, ...fields },
        })
    const control = async (action: string, target: Identity, fields: object = {}) =>
        (await controlReply(action, target, fields)).status

    /** Install one app generation with the given manifest profiles and provider grants. */
    const install = async (
        appId: string,
        providerProfiles: readonly LegacyFeatureDomain[],
        grants: ReturnType<typeof providerGrant>[],
        negotiated?: string,
    ) => {
        const identity = {
            appId,
            installationId: crypto.randomUUID(),
            generation: 1,
            uid: uidBase + identities.length,
        }
        identities.push(identity)
        expect(
            await control('register', identity, {
                leaseExpiresAt: leaseExpiresAt(),
                capabilities: [],
                providerProfiles,
                ...(negotiated !== undefined && {
                    versions: { appProtocol: negotiated, platformApi: negotiated },
                }),
            }),
        ).toBe(204)
        expect(await control('grants', identity, { grants })).toBe(204)
        return identity
    }
    const activate = async (identity: Identity) =>
        expect(await control('activate', identity, { leaseExpiresAt: leaseExpiresAt() })).toBe(204)

    const journalRows = () =>
        db
            .select({
                domain: legacyFeatureHandoffs.domain,
                installationId: legacyFeatureHandoffs.installationId,
                state: legacyFeatureHandoffs.state,
            })
            .from(legacyFeatureHandoffs)
            .where(inArray(legacyFeatureHandoffs.domain, [...domains]))
            .orderBy(legacyFeatureHandoffs.domain)
    const partCount = async (domain: LegacyFeatureDomain) =>
        (
            await db
                .select({ sequence: legacyFeatureHandoffParts.sequence })
                .from(legacyFeatureHandoffParts)
                .where(eq(legacyFeatureHandoffParts.domain, domain))
        ).length

    const release = async () => {
        shutdown.abort()
        if (originalKey === undefined) delete process.env.APP_ENCRYPTION_KEY
        else process.env.APP_ENCRYPTION_KEY = originalKey
        const installationIds = identities.map(({ installationId }) => installationId)
        if (installationIds.length === 0) return
        await db.transaction(async (transaction) => {
            await transaction
                .delete(auditEvents)
                .where(inArray(sql`${auditEvents.metadata}->>'installationId'`, installationIds))
            const owned = await transaction
                .select({ domain: legacyFeatureHandoffs.domain })
                .from(legacyFeatureHandoffs)
                .where(inArray(legacyFeatureHandoffs.installationId, installationIds))
            const ownedDomains = owned.map(({ domain }) => domain)
            if (ownedDomains.length > 0) {
                await transaction
                    .delete(legacyFeatureHandoffParts)
                    .where(inArray(legacyFeatureHandoffParts.domain, ownedDomains))
                await transaction
                    .delete(legacyFeatureHandoffs)
                    .where(inArray(legacyFeatureHandoffs.domain, ownedDomains))
            }
            await transaction
                .delete(appRuntimeGrants)
                .where(inArray(appRuntimeGrants.installationId, installationIds))
            await transaction
                .delete(appRuntimeGenerations)
                .where(inArray(appRuntimeGenerations.installationId, installationIds))
            await transaction
                .delete(appRuntimeInstallations)
                .where(inArray(appRuntimeInstallations.id, installationIds))
        })
    }

    return {
        db,
        handoffApi,
        listen,
        control,
        controlReply,
        install,
        activate,
        journalRows,
        partCount,
        release,
    }
}

integrationTest(
    'only a declared, granted live generation reads, exports and commits a built-in domain',
    async () => {
        const harness = await createHarness(['dns', 'monitoring', 'docker-discovery', 'oidc'], 81)
        const { db, install, activate, control, journalRows, partCount } = harness
        try {
            const dnsRecords: AppRuntimeJsonValue[] = [
                { zone: 'example.test', provider: 'synthetic' },
                { credential: 'legacy-dns-' + crypto.randomUUID() },
                { history: [1, 2, 3] },
            ]
            const dns = featureSource('dns', dnsRecords)
            const discovery = featureSource('docker-discovery', [{ connection: 'local' }])
            const api = harness.handoffApi({
                dns: dns.source,
                'docker-discovery': discovery.source,
            })

            const app = await install(
                'test.handoff-api',
                ['dns', 'monitoring', 'docker-discovery'],
                [
                    providerGrant('dns'),
                    providerGrant('monitoring'),
                    providerGrant('docker-discovery', false),
                ],
            )
            const rival = await install('test.handoff-rival', ['dns'], [providerGrant('dns')])

            // A preparing generation has no handoff authority yet; it repeats the read after activation.
            expect(await api.status(app, 'dns')).toMatchObject({
                status: 503,
                body: { code: 'generationPreparing' },
            })
            await activate(app)
            await activate(rival)

            expect(await api.status(app, 'dns')).toEqual({
                status: 200,
                body: { domain: 'dns', state: 'platform' },
            })
            // The domain must be declared, granted and allowed for the service principal.
            for (const [domain, status] of [
                ['oidc', 403],
                ['crowdsec', 403],
                ['docker-discovery', 403],
                ['proxy-hosts', 400],
            ] as const) {
                // oxlint-disable-next-line no-await-in-loop -- Each refusal is checked alone.
                const reply = await api.status(app, domain)
                expect(reply.status).toBe(status)
            }
            expect((await api.begin(app, 'docker-discovery')).body).toMatchObject({
                code: 'scopeDenied',
            })
            expect(discovery.state.exports).toBe(0)
            expect((await api.status({ ...app, uid: app.uid + 100 }, 'dns')).status).toBe(401)
            const otherDigest = 'b'.repeat(64)
            expect((await api.part(app, 'dns', 1_024, otherDigest)).status).toBe(400)
            expect((await api.part(app, 'dns', -1, otherDigest)).status).toBe(400)
            expect((await api.part(app, 'dns', 0)).status).toBe(400)
            expect((await api.part(app, 'dns', 0, 'not-a-digest')).status).toBe(400)
            expect((await api.commit(app, 'dns', 'not-a-digest')).status).toBe(400)

            // Without a registered source, platform keeps the domain and nothing is fenced.
            expect((await api.status(app, 'monitoring')).body).toEqual({
                domain: 'monitoring',
                state: 'platform',
            })
            expect(await api.begin(app, 'monitoring')).toMatchObject({
                status: 404,
                body: { code: 'notFound' },
            })
            expect((await api.part(app, 'monitoring', 0, otherDigest)).status).toBe(404)
            expect((await api.commit(app, 'monitoring', otherDigest)).status).toBe(404)
            expect(await journalRows()).toEqual([])

            // Nothing is exported yet.
            expect((await api.part(app, 'dns', 0, otherDigest)).status).toBe(404)
            expect((await api.commit(app, 'dns', otherDigest)).status).toBe(404)

            const begun = await api.begin(app, 'dns')
            expect(begun).toMatchObject({
                status: 200,
                body: { domain: 'dns', state: 'exported', partCount: 3 },
            })
            const { digest } = begun.body as { digest: string }
            expect(digest).toMatch(/^[a-f0-9]{64}$/u)
            expect(await api.begin(app, 'dns', 'begin-2')).toEqual(begun)
            expect(dns.state.exports).toBe(1)
            expect((await api.status(app, 'dns')).body).toEqual(begun.body)
            // A key reused for another domain is refused before the journal is touched.
            expect(await api.begin(app, 'monitoring', 'begin-1')).toMatchObject({
                status: 409,
                body: { code: 'idempotencyConflict' },
            })
            expect(await journalRows()).toEqual([
                { domain: 'dns', installationId: app.installationId, state: 'exported' },
            ])

            // Another installation never sees this handoff as a state.
            for (const reply of await Promise.all([
                api.status(rival, 'dns'),
                api.begin(rival, 'dns'),
                api.part(rival, 'dns', 0, digest),
                api.commit(rival, 'dns', digest),
                // A read bound to another export never returns a part of this one.
                api.part(app, 'dns', 0, otherDigest),
            ]))
                expect(reply).toMatchObject({ status: 409, body: { code: 'conflict' } })

            expect(
                await Promise.all(
                    dnsRecords.map((_, sequence) => api.part(app, 'dns', sequence, digest)),
                ),
            ).toEqual(
                dnsRecords.map((part, sequence) => ({ status: 200, body: { sequence, part } })),
            )
            expect((await api.part(app, 'dns', 3, digest)).status).toBe(404)

            // An unreadable part needs a platform repair, not a retry with other input.
            const at = and(
                eq(legacyFeatureHandoffParts.domain, 'dns'),
                eq(legacyFeatureHandoffParts.sequence, 1),
            )
            const [stored] = await db
                .select({ ciphertext: legacyFeatureHandoffParts.ciphertext })
                .from(legacyFeatureHandoffParts)
                .where(at)
            const ciphertext = stored!.ciphertext
            await db
                .update(legacyFeatureHandoffParts)
                .set({ ciphertext: ciphertext.map((byte) => byte ^ 0xff) })
                .where(at)
            expect(await api.part(app, 'dns', 1, digest)).toMatchObject({
                status: 503,
                body: { code: 'unavailable' },
            })
            await db.update(legacyFeatureHandoffParts).set({ ciphertext }).where(at)

            // Commit transfers exactly the exported digest and retires platform state once.
            expect(await api.commit(app, 'dns', otherDigest)).toMatchObject({
                status: 409,
                body: { code: 'conflict' },
            })
            expect(dns.state.retirements).toBe(0)
            const committed = { domain: 'dns', state: 'committed', digest }
            expect(await api.commit(app, 'dns', digest)).toEqual({ status: 200, body: committed })
            expect(await api.commit(app, 'dns', digest, 'commit-2')).toEqual({
                status: 200,
                body: committed,
            })
            // The refused commit above left its key unbound; the accepted one binds it.
            expect(await api.commit(app, 'dns', otherDigest, 'commit-1')).toMatchObject({
                status: 409,
                body: { code: 'idempotencyConflict' },
            })
            expect(dns.state).toMatchObject({ exports: 1, retirements: 1, records: [] })
            expect((await api.status(app, 'dns')).body).toEqual(committed)
            expect((await api.begin(app, 'dns', 'begin-3')).body).toEqual(committed)
            expect((await api.part(app, 'dns', 0, digest)).status).toBe(404)
            expect(await partCount('dns')).toBe(0)
            expect((await api.status(rival, 'dns')).status).toBe(409)

            // A platform version without the source still answers the recorded ownership.
            const unsourced = harness.handoffApi({})
            expect((await unsourced.begin(app, 'dns', 'begin-4')).body).toEqual(committed)
            expect((await unsourced.commit(app, 'dns', digest, 'commit-3')).body).toEqual(committed)
            expect(await unsourced.commit(app, 'dns', otherDigest, 'commit-4')).toMatchObject({
                status: 409,
                body: { code: 'conflict' },
            })
            expect((await unsourced.commit(rival, 'dns', digest)).status).toBe(409)
            expect(dns.state.retirements).toBe(1)

            // A source registered under the wrong domain is a platform fault.
            const misregistered = harness.handoffApi({ monitoring: dns.source })
            expect(await misregistered.status(app, 'monitoring')).toMatchObject({
                status: 503,
                body: { code: 'unavailable' },
            })

            // An update moves the authority to the new generation; ownership stays per installation.
            const next = { ...app, generation: 2 }
            expect(
                await control('register', next, {
                    leaseExpiresAt: leaseExpiresAt(),
                    capabilities: [],
                    providerProfiles: ['dns'],
                }),
            ).toBe(204)
            expect(await control('grants', next, { grants: [providerGrant('dns')] })).toBe(204)
            await activate(next)
            expect((await api.status(app, 'dns')).status).toBe(401)
            expect((await api.status(next, 'dns')).body).toEqual(committed)
            expect((await api.status(next, 'monitoring')).status).toBe(403)
            await db
                .update(appRuntimeGenerations)
                .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
                .where(eq(appRuntimeGenerations.installationId, next.installationId))
            expect((await api.status(next, 'dns')).status).toBe(401)
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

integrationTest(
    'expired authority, bounded keys and a missing source never complete a handoff',
    async () => {
        const harness = await createHarness(['load-balancer'], 82)
        const { db, install, activate, journalRows } = harness
        try {
            const balancer = featureSource('load-balancer', [{ pool: 'web' }])
            const api = harness.handoffApi({ 'load-balancer': balancer.source })
            const unsourced = harness.handoffApi({})
            const app = await install(
                'test.handoff-unsourced',
                ['load-balancer'],
                [providerGrant('load-balancer')],
            )
            await activate(app)
            const setLease = (expiresAt: Date) =>
                db
                    .update(appRuntimeGenerations)
                    .set({ leaseExpiresAt: expiresAt })
                    .where(eq(appRuntimeGenerations.installationId, app.installationId))

            // An export that outlives the caller's lease is rolled back and never answered. The
            // export holds until the deadline passed, so authorization surely ran before it.
            const exportEntered = Promise.withResolvers<'entered'>()
            const releaseExport = Promise.withResolvers<void>()
            const slow = harness.handoffApi({
                'load-balancer': {
                    ...balancer.source,
                    export: async (transaction, emit) => {
                        exportEntered.resolve('entered')
                        await releaseExport.promise
                        await balancer.source.export(transaction, emit)
                    },
                },
            })
            const leaseDeadline = Date.now() + 2_000
            await setLease(new Date(leaseDeadline))
            const expiring = slow.begin(app, 'load-balancer')
            try {
                expect(
                    await Promise.race([exportEntered.promise, expiring.then(() => 'replied')]),
                ).toBe('entered')
                await Bun.sleep(Math.max(0, leaseDeadline - Date.now()) + 50)
            } finally {
                releaseExport.resolve()
            }
            expect(await expiring).toMatchObject({ status: 401, body: { code: 'unauthorized' } })
            expect(balancer.state.exports).toBe(1)
            expect(await journalRows()).toEqual([])
            await setLease(new Date(Date.now() + 60_000))

            // Expired keys and the oldest beyond the per-installation bound are forgotten.
            const { requestKeyRetentionMs, requestKeysPerInstallation } = LEGACY_HANDOFF_LIMITS
            const storedKey = (key: string, createdAt: Date) => ({
                installationId: app.installationId,
                actor: 'service',
                operation: 'begin' as const,
                key,
                fingerprint: 'c'.repeat(64),
                createdAt,
            })
            await db
                .insert(legacyFeatureHandoffRequests)
                .values([
                    storedKey('expired', new Date(Date.now() - requestKeyRetentionMs - 60_000)),
                    ...Array.from({ length: requestKeysPerInstallation }, (_, index) =>
                        storedKey('kept-' + index, new Date(Date.now() - 3_600_000 + index)),
                    ),
                ])
            const keys = async () =>
                (
                    await db
                        .select({ key: legacyFeatureHandoffRequests.key })
                        .from(legacyFeatureHandoffRequests)
                        .where(eq(legacyFeatureHandoffRequests.installationId, app.installationId))
                ).map(({ key }) => key)

            const begun = await api.begin(app, 'load-balancer')
            const remaining = await keys()
            expect(remaining).toHaveLength(requestKeysPerInstallation)
            expect(remaining).toContain('begin-1')
            expect(remaining).not.toContain('expired')
            expect(remaining).not.toContain('kept-0')
            expect(remaining).toContain('kept-1')
            const { digest } = begun.body as { digest: string }
            expect((await unsourced.begin(app, 'load-balancer')).body).toEqual(begun.body)
            expect(await unsourced.commit(app, 'load-balancer', digest)).toMatchObject({
                status: 503,
                body: { code: 'unavailable' },
            })
            expect(balancer.state.retirements).toBe(0)
            expect((await api.commit(app, 'load-balancer', digest)).body).toEqual({
                domain: 'load-balancer',
                state: 'committed',
                digest,
            })
            expect(balancer.state.retirements).toBe(1)
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

integrationTest(
    'removal discovery preserves handoffs and stopped abort only returns open domains to platform',
    async () => {
        const harness = await createHarness(['load-balancer', 'oidc'], 83)
        const { db, install, activate, control, controlReply, journalRows, partCount } = harness
        const { withPlatformOwnedLegacyFeature } =
            await import('@/server/LegacyHandoff/ownership.server.ts')
        const { subscribeToLegacyFeatureOwnership } =
            await import('@/server/LegacyHandoff/ownership-signal.server.ts')
        try {
            const balancer = featureSource('load-balancer', [{ pool: 'web' }, { pool: 'api' }])
            const oidcRecords: AppRuntimeJsonValue[] = [{ issuer: 'https://id.example.test' }]
            const oidc = featureSource('oidc', oidcRecords)
            const api = harness.handoffApi({
                'load-balancer': balancer.source,
                oidc: oidc.source,
            })
            const leaving = await install(
                'test.handoff-leaving',
                ['load-balancer', 'oidc'],
                [providerGrant('load-balancer'), providerGrant('oidc')],
            )
            const staying = await install('test.handoff-staying', ['oidc'], [providerGrant('oidc')])
            await activate(leaving)
            await activate(staying)

            const balancerExport = await api.begin(leaving, 'load-balancer', 'begin-lb')
            const { digest } = balancerExport.body as { digest: string }
            expect((await api.commit(leaving, 'load-balancer', digest)).status).toBe(200)
            expect((await api.begin(leaving, 'oidc', 'begin-oidc')).body).toMatchObject({
                state: 'exported',
                partCount: 1,
            })
            const platformWrite = () =>
                db.transaction((transaction) =>
                    withPlatformOwnedLegacyFeature(transaction, 'oidc', () =>
                        Promise.resolve('platform wrote'),
                    ),
                )
            expect(await platformWrite()).toEqual({ owned: false })

            const noDependencies = {
                status: 200,
                body: { openHandoffs: [], providerDependencies: [] },
            }
            expect(await controlReply('removable', staying)).toEqual(noDependencies)
            expect(
                await controlReply('removable', {
                    ...leaving,
                    installationId: crypto.randomUUID(),
                }),
            ).toEqual(noDependencies)
            expect(await controlReply('removable', leaving)).toEqual({
                status: 200,
                body: { openHandoffs: ['oidc'], providerDependencies: ['load-balancer'] },
            })
            expect(await control('abort-handoffs', { ...leaving, uid: staying.uid })).toBe(401)
            expect(await control('abort-handoffs', leaving)).toBe(409)
            const preparing = { ...leaving, generation: 2 }
            expect(
                await control('register', preparing, {
                    leaseExpiresAt: leaseExpiresAt(),
                    capabilities: [],
                    providerProfiles: ['load-balancer', 'oidc'],
                }),
            ).toBe(204)
            expect(await control('revoke', leaving)).toBe(204)
            expect(await control('abort-handoffs', leaving)).toBe(409)

            const committedOnly = [
                {
                    domain: 'load-balancer',
                    installationId: leaving.installationId,
                    state: 'committed' as const,
                },
            ]
            expect(await journalRows()).toEqual([
                ...committedOnly,
                { domain: 'oidc', installationId: leaving.installationId, state: 'exported' },
            ])
            expect(await partCount('oidc')).toBe(1)
            expect(await platformWrite()).toEqual({ owned: false })

            expect(await control('revoke', preparing)).toBe(204)
            expect(await control('abort-handoffs', preparing)).toBe(204)
            expect(await control('abort-handoffs', preparing)).toBe(204)
            expect(await controlReply('removable', preparing)).toEqual({
                status: 200,
                body: { openHandoffs: [], providerDependencies: ['load-balancer'] },
            })
            expect(await journalRows()).toEqual(committedOnly)
            expect(await partCount('oidc')).toBe(0)
            expect(oidc.state).toMatchObject({ exports: 1, retirements: 0, records: oidcRecords })
            expect(balancer.state.retirements).toBe(1)
            expect(await platformWrite()).toEqual({ owned: true, value: 'platform wrote' })

            // Another official app can now take over the released domain.
            expect((await api.begin(staying, 'oidc')).body).toMatchObject({ state: 'exported' })
            expect(oidc.state.exports).toBe(2)
            expect((await api.status(staying, 'load-balancer')).status).toBe(403)
            expect(await control('revoke', staying)).toBe(204)
            expect(await control('abort-handoffs', staying)).toBe(204)
            expect(await partCount('oidc')).toBe(0)
            expect(await journalRows()).toEqual(committedOnly)

            // An interrupted reinstall can start another export before the app manager journals
            // the installation as active. Purging must also release that export after retirement.
            const reinstalling = { ...leaving, generation: 3 }
            expect(
                await control('register', reinstalling, {
                    leaseExpiresAt: leaseExpiresAt(),
                    capabilities: [],
                    providerProfiles: ['load-balancer', 'oidc'],
                }),
            ).toBe(204)
            expect(
                await control('grants', reinstalling, {
                    grants: [providerGrant('load-balancer'), providerGrant('oidc')],
                }),
            ).toBe(204)
            await activate(reinstalling)
            expect((await api.begin(reinstalling, 'oidc', 'reinstall-oidc')).body).toMatchObject({
                state: 'exported',
            })

            const requestKeys = () =>
                db
                    .select({ key: legacyFeatureHandoffRequests.key })
                    .from(legacyFeatureHandoffRequests)
                    .where(eq(legacyFeatureHandoffRequests.installationId, leaving.installationId))
            expect(await requestKeys()).not.toEqual([])
            let ownershipSignals = 0
            const unsubscribe = subscribeToLegacyFeatureOwnership('oidc', () => {
                ownershipSignals += 1
            })
            try {
                expect(await control('purge-data', leaving)).toBe(409)
                expect(ownershipSignals).toBe(0)
                expect(await partCount('oidc')).toBe(1)
                expect(await platformWrite()).toEqual({ owned: false })
                expect(await control('revoke', reinstalling)).toBe(204)
                expect(await control('purge-data', leaving)).toBe(204)
                expect(ownershipSignals).toBe(1)
            } finally {
                unsubscribe()
            }
            expect(await requestKeys()).toEqual([])
            expect(await partCount('oidc')).toBe(0)
            expect(await journalRows()).toEqual(committedOnly)
            expect(await platformWrite()).toEqual({ owned: true, value: 'platform wrote' })
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

integrationTest(
    'a begin waiting for an installation lock is rolled back when the broker exits',
    async () => {
        const harness = await createHarness(['load-balancer'], 84)
        const { db, install, activate, journalRows } = harness
        try {
            const balancer = featureSource('load-balancer', [{ pool: 'web' }])
            const app = await install(
                'test.handoff-in-flight',
                ['load-balancer'],
                [providerGrant('load-balancer')],
            )
            await activate(app)
            // The export runs inside the begin's transaction, so its backend is the begin's session.
            let exportPid: number | undefined
            const { server, settled, beginOverSocket } = harness.listen({
                'load-balancer': {
                    ...balancer.source,
                    export: async (transaction, emit) => {
                        const [session] = await transaction.execute<{ pid: number }>(
                            sql`select pg_backend_pid() as pid`,
                        )
                        exportPid = Number(session!.pid)
                        await balancer.source.export(transaction, emit)
                    },
                },
            })
            const checkHeld = Promise.withResolvers<number>()
            const releaseCheck = Promise.withResolvers<void>()
            let check: Promise<unknown> | undefined
            try {
                // Hold the installation row so the begin waits until its broker exits.
                check = db.transaction(async (transaction) => {
                    const [session] = await transaction.execute<{ pid: number }>(
                        sql`select pg_backend_pid() as pid`,
                    )
                    await transaction
                        .select({ id: appRuntimeInstallations.id })
                        .from(appRuntimeInstallations)
                        .where(eq(appRuntimeInstallations.id, app.installationId))
                        .for('update')
                    checkHeld.resolve(Number(session!.pid))
                    await releaseCheck.promise
                })
                // A failing lock setup rejects the check before it is held; let it end the test.
                const checkFailed = check.then(() => new Promise<never>(() => undefined))
                // The race or the cleanup below reports the rejection.
                checkFailed.catch(() => undefined)
                const checkPid = await Promise.race([checkHeld.promise, checkFailed])
                const socket = await beginOverSocket(app, 'load-balancer', 'begin-1')
                // Find the begin's session: it waits to share-lock this installation row, and the
                // lock holder's backend must be among the PIDs blocking exactly that session.
                let beginPid: number | undefined
                for (let attempt = 0; attempt < 150 && beginPid === undefined; attempt += 1) {
                    // oxlint-disable-next-line no-await-in-loop -- Poll the lock graph until the begin waits.
                    const [waiting] = await db.execute<{ pid: number; blockers: number[] }>(sql`
                        select pid, pg_blocking_pids(pid) as blockers
                        from pg_stat_activity
                        where datname = current_database() and pid <> ${checkPid}
                            and wait_event_type = 'Lock'
                            and query ilike '%app_runtime_installations%for share%'`)
                    if (waiting) {
                        expect(waiting.blockers.map(Number)).toContain(checkPid)
                        beginPid = Number(waiting.pid)
                    }
                    // oxlint-disable-next-line no-await-in-loop -- See above.
                    else await Bun.sleep(20)
                }
                if (beginPid === undefined)
                    throw new Error('The begin never waited on the installation lock')
                expect(settled).toHaveLength(1)
                // The broker exits, then the check commits and the begin runs its export.
                socket.end()
                await Bun.sleep(100)
                releaseCheck.resolve()
                await check
                await Promise.all(settled)
                expect(settled).toHaveLength(1)
                expect(balancer.state.exports).toBe(1)
                // The session that waited on the check is the one that ran the rolled-back export.
                expect(exportPid).toBe(beginPid)
                expect(await journalRows()).toEqual([])
            } finally {
                releaseCheck.resolve()
                await check?.catch(() => undefined)
                await server.stop(true)
            }
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

const handoffAbort = (digest: string, extra: object = {}) => ({
    digest,
    reason: 'invalidExport',
    ...extra,
})

integrationTest(
    'abort gives the domain back, restores platform state and records the refusal until a commit',
    async () => {
        const harness = await createHarness(['dns'], 91)
        const { db, install, activate, journalRows, partCount } = harness
        try {
            const secret = 'legacy-dns-' + crypto.randomUUID()
            const dns = featureSource('dns', [{ credential: secret }, { zone: 'example.test' }])
            const api = harness.handoffApi({ dns: dns.source })
            const app = await install('test.abort', ['dns'], [providerGrant('dns')], '1.1.0')
            await activate(app)
            const rival = await install(
                'test.abort-rival',
                ['dns'],
                [providerGrant('dns')],
                '1.1.0',
            )
            await activate(rival)

            // Nothing is offered back before a handoff: abort has nothing to undo and records nothing.
            const nothing = await api.abort(app, 'dns', handoffAbort('c'.repeat(64)), 'abort-0')
            expect(nothing).toEqual({
                status: 200,
                body: { domain: 'dns', state: 'platform', offered: true, refused: null },
            })
            expect(dns.state.restores).toBe(0)

            const begun = await api.begin(app, 'dns')
            const { digest } = begun.body as { digest: string }
            expect(begun.body).toMatchObject({ state: 'exported', offered: true, refused: null })

            // A malformed refusal is rejected before anything changes.
            for (const body of [
                { digest },
                { digest, reason: 'because' },
                handoffAbort(digest, { detail: 'a\nb' }),
                handoffAbort(digest, { detail: '' }),
                handoffAbort(digest, { detail: 'x'.repeat(501) }),
                handoffAbort(digest, { other: true }),
                handoffAbort('not-a-digest'),
            ]) {
                // oxlint-disable-next-line no-await-in-loop -- Each refusal is checked alone.
                expect((await api.abort(app, 'dns', body, 'abort-bad')).status).toBe(400)
            }
            expect(await journalRows()).toHaveLength(1)

            // Another installation, or another digest, cannot refuse this export.
            expect(await api.abort(rival, 'dns', handoffAbort(digest), 'abort-r')).toMatchObject({
                status: 409,
                body: { code: 'conflict' },
            })
            expect(
                await api.abort(app, 'dns', handoffAbort('d'.repeat(64)), 'abort-wrong'),
            ).toMatchObject({ status: 409, body: { code: 'conflict' } })
            expect(dns.state.restores).toBe(0)
            expect(await journalRows()).toHaveLength(1)

            const detail = 'The header row is not the one this app reads'
            const body = handoffAbort(digest, { detail })
            const refused = await api.abort(app, 'dns', body, 'abort-1')
            expect(refused.status).toBe(200)
            const { refused: seen } = refused.body as { refused: { reason: string; at: string } }
            expect(refused.body).toEqual({
                domain: 'dns',
                state: 'platform',
                offered: true,
                refused: { reason: 'invalidExport', at: seen.at },
            })
            expect(new Date(seen.at).toISOString()).toBe(seen.at)
            // The source's restore ran once, the export is gone and platform owns the domain again.
            expect(dns.state.restores).toBe(1)
            expect(await journalRows()).toEqual([])
            expect(await partCount('dns')).toBe(0)
            expect(await api.status(app, 'dns')).toEqual(refused)
            const [stored] = await db
                .select({
                    reason: legacyFeatureHandoffRefusals.reason,
                    detail: legacyFeatureHandoffRefusals.detail,
                })
                .from(legacyFeatureHandoffRefusals)
                .where(eq(legacyFeatureHandoffRefusals.installationId, app.installationId))
            expect(stored).toEqual({ reason: 'invalidExport', detail })
            // Administrators see the refusal where they see the handoff state.
            const { inspectLegacyFeaturesInTransaction } =
                await import('@/server/LegacyHandoff/journal.server.ts')
            const inspected = async () =>
                (
                    await db.transaction(
                        (transaction) =>
                            inspectLegacyFeaturesInTransaction(transaction, { dns: dns.source }),
                        { accessMode: 'read only' },
                    )
                ).find(({ domain }) => domain === 'dns')
            expect((await inspected())?.refusals).toEqual([
                { appId: 'test.abort', reason: 'invalidExport', detail, at: seen.at },
            ])

            // A retry with the same key and input repeats the answer; nothing runs twice.
            expect(await api.abort(app, 'dns', body, 'abort-1')).toEqual(refused)
            expect(dns.state.restores).toBe(1)
            // The same key with other input is a conflict, whichever member differs.
            for (const other of [
                handoffAbort(digest, { detail: 'another text' }),
                handoffAbort(digest),
                handoffAbort(digest, { detail, reason: 'other' }),
                handoffAbort('e'.repeat(64), { detail }),
            ]) {
                // oxlint-disable-next-line no-await-in-loop -- Each variant is checked alone.
                expect(await api.abort(app, 'dns', other, 'abort-1')).toMatchObject({
                    status: 409,
                    body: { code: 'idempotencyConflict' },
                })
            }
            // Without a handoff a later abort is the idempotent platform answer and keeps the record.
            expect(await api.abort(app, 'dns', body, 'abort-2')).toEqual(refused)
            expect(dns.state.restores).toBe(1)

            // The app begins again and works on a fresh export; the refusal stays visible meanwhile.
            const again = await api.begin(app, 'dns', 'begin-2')
            expect(again.body).toMatchObject({
                state: 'exported',
                offered: true,
                refused: { reason: 'invalidExport', at: seen.at },
            })
            expect(dns.state.exports).toBe(2)
            const exportedAgain = (again.body as { digest: string }).digest
            // A second refusal replaces the record.
            const second = await api.abort(
                app,
                'dns',
                { digest: exportedAgain, reason: 'importFailed' },
                'abort-3',
            )
            expect(second.body).toMatchObject({ refused: { reason: 'importFailed' } })
            expect(dns.state.restores).toBe(2)
            const [replaced] = await db
                .select({ detail: legacyFeatureHandoffRefusals.detail })
                .from(legacyFeatureHandoffRefusals)
                .where(eq(legacyFeatureHandoffRefusals.installationId, app.installationId))
            expect(replaced?.detail).toBeNull()

            // Commit finishes the handoff and clears the refusal; abort is refused from then on.
            const third = await api.begin(app, 'dns', 'begin-3')
            const final = (third.body as { digest: string }).digest
            expect(await api.commit(app, 'dns', final)).toEqual({
                status: 200,
                body: {
                    domain: 'dns',
                    state: 'committed',
                    digest: final,
                    offered: true,
                    refused: null,
                },
            })
            expect(
                await db
                    .select()
                    .from(legacyFeatureHandoffRefusals)
                    .where(eq(legacyFeatureHandoffRefusals.installationId, app.installationId)),
            ).toEqual([])
            expect(await inspected()).not.toHaveProperty('refusals')
            // Another digest is no refusal of the committed export.
            expect(
                await api.abort(app, 'dns', handoffAbort('f'.repeat(64)), 'abort-wrong'),
            ).toMatchObject({ status: 409, body: { code: 'conflict' } })
            expect(await api.abort(app, 'dns', handoffAbort(final), 'abort-4')).toMatchObject({
                status: 409,
                body: { code: 'handoffCommitted' },
            })
            // The refused request left no key behind, and the committed state is untouched.
            expect(await journalRows()).toEqual([
                { domain: 'dns', installationId: app.installationId, state: 'committed' },
            ])
            expect(dns.state.restores).toBe(2)
            // Another installation sees a conflict, never the committed state of this one.
            expect(await api.abort(rival, 'dns', handoffAbort(final), 'abort-r2')).toMatchObject({
                status: 409,
                body: { code: 'conflict' },
            })
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

integrationTest(
    'offered and refused reach only apps that negotiated platform API 1.1.0',
    async () => {
        const harness = await createHarness(['dns', 'oidc'], 92)
        const { install, activate, control } = harness
        try {
            const dns = featureSource('dns', [{ zone: 'example.test' }])
            const api = harness.handoffApi({ dns: dns.source })
            const grants = [providerGrant('dns'), providerGrant('oidc')]
            const old = await install('test.availability-old', ['dns', 'oidc'], grants)
            const current = await install('test.availability-new', ['dns', 'oidc'], grants, '1.1.0')
            const later = await install('test.availability-later', ['dns', 'oidc'], grants, '1.1.0')
            await Promise.all([old, current, later].map(activate))

            // Negotiated versions must be versions, and a registration repeats them unchanged.
            const registration = (negotiated: string) => ({
                leaseExpiresAt: leaseExpiresAt(),
                capabilities: [],
                providerProfiles: ['dns', 'oidc'],
                versions: { appProtocol: negotiated, platformApi: negotiated },
            })
            expect(await control('register', current, registration('1.1.0'))).toBe(204)
            expect(await control('register', current, registration('1.0.0'))).toBe(409)
            const stranger = { ...current, installationId: crypto.randomUUID(), uid: 59_999 }
            for (const minimum of ['1.1', '>=1.1.0', '1.1.0 ', '01.1.0', '1.1.0.0']) {
                // oxlint-disable-next-line no-await-in-loop -- Each value is checked alone.
                expect(await control('register', stranger, registration(minimum))).toBe(400)
            }

            // The context reports what each installation negotiated, not one platform version.
            for (const [app, version] of [
                [old, '1.0.0'],
                [current, '1.1.0'],
                [later, '1.1.0'],
            ] as const) {
                // oxlint-disable-next-line no-await-in-loop -- Each app is checked alone.
                expect((await api.context(app)).body).toMatchObject({
                    versions: { appProtocol: version, platformApi: version },
                })
            }

            // The status shape is closed for older SDKs: they get exactly the 1.0.0 members.
            expect((await api.status(old, 'dns')).body).toStrictEqual({
                domain: 'dns',
                state: 'platform',
            })
            for (const app of [current, later]) {
                // oxlint-disable-next-line no-await-in-loop -- Each app is checked alone.
                expect((await api.status(app, 'dns')).body).toStrictEqual({
                    domain: 'dns',
                    state: 'platform',
                    offered: true,
                    refused: null,
                })
            }
            // A domain without a source is not offered; begin answers 404 as documented.
            expect((await api.status(old, 'oidc')).body).toStrictEqual({
                domain: 'oidc',
                state: 'platform',
            })
            expect((await api.status(current, 'oidc')).body).toStrictEqual({
                domain: 'oidc',
                state: 'platform',
                offered: false,
                refused: null,
            })
            expect((await api.begin(current, 'oidc')).status).toBe(404)

            const begun = await api.begin(old, 'dns')
            expect(begun.body).toStrictEqual({
                domain: 'dns',
                state: 'exported',
                digest: (begun.body as { digest: string }).digest,
                partCount: 1,
            })
            // Another installation's handoff is a conflict for the newer apps as well.
            expect((await api.status(current, 'dns')).status).toBe(409)
            const { digest } = begun.body as { digest: string }
            // Abort is a protocol 1.1.0 operation: an app that negotiated 1.0.0 gets the answer of
            // an unknown operation and its handoff stays as it was.
            expect(await api.abort(old, 'dns', handoffAbort(digest), 'abort-1')).toMatchObject({
                status: 404,
                body: { code: 'notFound' },
            })
            expect((await api.status(old, 'dns')).body).toMatchObject({
                state: 'exported',
                digest,
            })
            expect(dns.state.restores).toBe(0)
            expect((await api.status(current, 'dns')).status).toBe(409)
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

integrationTest(
    'the audit event of an abort names the refusal and carries no export or detail text',
    async () => {
        const harness = await createHarness(['dns'], 93)
        const { db, install, activate } = harness
        try {
            const secret = 'legacy-dns-' + crypto.randomUUID()
            const detail = 'SECRET-DETAIL-' + crypto.randomUUID()
            const dns = featureSource('dns', [{ credential: secret }])
            const api = harness.handoffApi({ dns: dns.source })
            const app = await install('test.abort-audit', ['dns'], [providerGrant('dns')], '1.1.0')
            await activate(app)
            const { digest } = (await api.begin(app, 'dns')).body as { digest: string }
            const body = handoffAbort(digest, { detail, reason: 'unsupportedFormat' })
            expect((await api.abort(app, 'dns', body, 'abort-1')).status).toBe(200)
            // A repeat is no second refusal.
            expect((await api.abort(app, 'dns', body, 'abort-1')).status).toBe(200)
            const events = await db
                .select()
                .from(auditEvents)
                .where(sql`${auditEvents.metadata}->>'installationId' = ${app.installationId}`)
            expect(events).toHaveLength(1)
            expect(events[0]).toMatchObject({
                actorKind: 'system',
                actorUserId: null,
                action: 'abort',
                resource: 'app-legacy-handoff',
                result: 'success',
                metadata: {
                    appId: 'test.abort-audit',
                    installationId: app.installationId,
                    handoffDomain: 'dns',
                    handoffReason: 'unsupportedFormat',
                },
            })
            const text = JSON.stringify(events)
            for (const forbidden of [detail, secret, digest]) expect(text).not.toContain(forbidden)
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)

integrationTest(
    'a migrated UI generation without a stored bridge version speaks 1.0.0 and replays its registration',
    async () => {
        const harness = await createHarness(['dns'], 94)
        const { db, install, activate, control } = harness
        try {
            const api = harness.handoffApi({})
            const ui = await install('test.migrated-ui', ['dns'], [providerGrant('dns')])
            const headless = await install(
                'test.migrated-headless',
                ['dns'],
                [providerGrant('dns')],
            )
            await Promise.all([ui, headless].map(activate))
            // Register the UI app again as a UI generation, as a migrated row would be.
            await db
                .update(appRuntimeGenerations)
                .set({ hasUi: true, uiBridgeVersion: null })
                .where(eq(appRuntimeGenerations.installationId, ui.installationId))
            expect((await api.context(ui)).body).toMatchObject({
                versions: { appProtocol: '1.0.0', platformApi: '1.0.0', uiBridge: '1.0.0' },
            })
            const replay = {
                leaseExpiresAt: leaseExpiresAt(),
                capabilities: [],
                providerProfiles: ['dns'],
                hasUi: true,
                versions: { appProtocol: '1.0.0', platformApi: '1.0.0', uiBridge: '1.0.0' },
            }
            expect(await control('register', ui, replay)).toBe(204)
            // A headless row stays without a bridge.
            const reply = (await api.context(headless)).body as { versions: object }
            expect(reply.versions).toEqual({ appProtocol: '1.0.0', platformApi: '1.0.0' })
        } finally {
            await harness.release()
        }
    },
    handoffTestTimeoutMs,
)
