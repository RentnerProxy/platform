import { afterEach, beforeAll, expect, mock, spyOn } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import {
    appRuntimeGenerations,
    appRuntimeGrants,
    appRuntimeInstallations,
    legacyFeatureHandoffParts,
    legacyFeatureHandoffs,
    proxyHosts,
    systemSettings,
} from '@/db/schema.ts'
import {
    discoveryCandidate,
    discoveryRegistry,
    discoverySnapshot,
    DISCOVERY_HOST,
} from '@/tests/Helpers/discoveryFixture.ts'
import {
    asBackendActor,
    backendCoverageEnabled,
    cleanupBackendCoverage,
    createBackendActor,
    database,
    initializeBackendRegistry,
    integrationTest,
} from '@/tests/Helpers/backendCoverageFixture.ts'
import { dockerDiscoveryController } from '@/server/Controller/docker-discovery.server.ts'
import * as proxy from '@/server/Controller/proxy.server.ts'
import * as limiter from '@/server/Valkey/rate-limiter.service.ts'
import { readProxyRuntimeSnapshot } from '@/server/ProxyRuntime/proxy-runtime-data.ts'
import {
    lockProxyRuntimeSettings,
    PROXY_RUNTIME_SETTINGS_KEY,
} from '@/server/ProxyRuntime/proxy-runtime-settings.ts'
import * as runtime from '@/server/ProxyRuntime/proxy-runtime.service.ts'
import * as changes from '@/server/WebSockets/applicationChanges.ts'
import {
    discoveryEndpointHash,
    discoverySourceKey,
} from '@/server/Admin/DockerDiscovery/discovery-plan.ts'
import { exportDiscoveryBindings } from '@/server/Admin/DockerDiscovery/discovery-handoff.server.ts'
import {
    changeDiscoveryService,
    connectDiscoveryService,
    getDiscoveryOverviewService,
} from '@/server/Admin/DockerDiscovery/discovery-management.service.ts'
import {
    createDockerDiscoveryWorker,
    createRestartableDiscoveryWorker,
} from '@/server/Admin/DockerDiscovery/discovery-worker.ts'
import { DiscoveryFinalizationError } from '@/server/Admin/DockerDiscovery/discovery-observer.ts'
import * as storage from '@/server/Admin/DockerDiscovery/discovery-storage.server.ts'
import type { DiscoveryRegistry } from '@/lib/DockerDiscovery/Types/management.types.ts'
import type { LegacyFeatureHandoffSource } from '@/server/LegacyHandoff/Types/legacy-handoff.types.ts'
import {
    abortLegacyFeatureHandoffInTransaction,
    beginLegacyFeatureHandoffInTransaction,
    commitLegacyFeatureHandoffInTransaction,
    readLegacyFeatureHandoffPartInTransaction,
} from '@/server/LegacyHandoff/journal.server.ts'
import { createLegacyFeatureWorkerGate } from '@/server/LegacyHandoff/worker-admission.server.ts'
import { signalLegacyFeatureOwnership } from '@/server/LegacyHandoff/ownership-signal.server.ts'
import {
    APP_DOCKER_CONNECTION_ID,
    APP_DOCKER_INVENTORY_CAPABILITY,
} from '@/config/docker-discovery.config.ts'
import { APP_RUNTIME_SUPPORT_CAPABILITIES } from '@/server/AppRuntime/authority.server.ts'
import { createAppRuntimeGateway } from '@/server/AppRuntime/gateway.server.ts'
import {
    activateAppRuntimeGenerationInTransaction,
    registerAppRuntimeGenerationInTransaction,
    replaceAppRuntimeGrantsInTransaction,
    revokeAppRuntimeGenerationInTransaction,
} from '@/server/AppRuntime/lifecycle.server.ts'
import { executeAppRuntimeCall } from '@/server/AppRuntime/services.server.ts'

const settingsKeys = ['docker_discovery_management_v1', PROXY_RUNTIME_SETTINGS_KEY]
const domain = 'docker-discovery'
const installationId = crypto.randomUUID()
const ownedHosts: string[] = []
const endpoint = 'http://docker-proxy:2375'
const source: LegacyFeatureHandoffSource = {
    domain,
    inspect: async () => ({ configured: true, references: 0 }),
    export: exportDiscoveryBindings,
    retire: async () => {},
}
const originalKey = process.env.APP_ENCRYPTION_KEY
let saved: (typeof systemSettings.$inferSelect)[] = []
let initialized = false
beforeAll(async () => {
    if (!backendCoverageEnabled) return
    await initializeBackendRegistry()
    const existing = await database
        .select()
        .from(legacyFeatureHandoffs)
        .where(eq(legacyFeatureHandoffs.domain, domain))
    if (existing.length) throw new Error('Discovery handoff tests require an isolated database')
    saved = await database
        .select()
        .from(systemSettings)
        .where(inArray(systemSettings.key, settingsKeys))
    initialized = true
})
afterEach(async () => {
    mock.restore()
    if (originalKey === undefined) delete process.env.APP_ENCRYPTION_KEY
    else process.env.APP_ENCRYPTION_KEY = originalKey
    if (!initialized) return
    await database.transaction(async (transaction) => {
        const [owner] = await transaction
            .select()
            .from(legacyFeatureHandoffs)
            .where(eq(legacyFeatureHandoffs.domain, domain))
            .for('update')
        if (owner?.installationId === installationId) {
            await transaction
                .delete(legacyFeatureHandoffParts)
                .where(eq(legacyFeatureHandoffParts.domain, domain))
        }
        await transaction
            .delete(legacyFeatureHandoffs)
            .where(eq(legacyFeatureHandoffs.installationId, installationId))
        await transaction
            .delete(appRuntimeGrants)
            .where(eq(appRuntimeGrants.installationId, installationId))
        await transaction
            .delete(appRuntimeGenerations)
            .where(eq(appRuntimeGenerations.installationId, installationId))
        if (ownedHosts.length)
            await transaction.delete(proxyHosts).where(inArray(proxyHosts.id, ownedHosts.splice(0)))
        await transaction
            .delete(appRuntimeInstallations)
            .where(eq(appRuntimeInstallations.id, installationId))
        await transaction.delete(systemSettings).where(inArray(systemSettings.key, settingsKeys))
        if (saved.length) await transaction.insert(systemSettings).values(saved)
    })
    await cleanupBackendCoverage()
})
async function setup(overrides: Partial<DiscoveryRegistry> = {}, appId = 'test.discovery-handoff') {
    const actor = await createBackendActor()
    spyOn(limiter, 'consumeRateLimit').mockResolvedValue({
        count: 1,
        limit: 10,
        remaining: 9,
        ttlMs: 60_000,
    })
    process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 63).toString('base64')
    const identity = {
        installationId,
        appId,
        generation: 1,
        uid: 20_000 + Math.floor(Math.random() * 39_000),
    }
    await database.insert(appRuntimeInstallations).values({
        id: installationId,
        appId,
        uid: identity.uid,
    })
    const registry = discoveryRegistry({
        actorUserId: actor,
        enabled: true,
        endpointHash: discoveryEndpointHash(endpoint),
        connectorRevision: 1,
        ...overrides,
    })
    await database.transaction(async (transaction) => {
        await lockProxyRuntimeSettings(transaction)
        await storage.writeDiscoveryRegistry(transaction, registry)
    })
    const observed = {
        cursor: { runtimeId: 'a'.repeat(32), generation: 1 },
        snapshot: discoverySnapshot([]),
    }
    spyOn(dockerDiscoveryController, 'status').mockResolvedValue(observed.snapshot)
    const watch = spyOn(dockerDiscoveryController, 'watch').mockResolvedValue(observed)
    const apply = spyOn(runtime, 'reconcileProxyConfigurationService').mockResolvedValue('applied')
    const save = spyOn(dockerDiscoveryController, 'save').mockImplementation(async () => {
        throw new Error('A fenced action attempted to save a connection')
    })
    return { actor, registry, watch, apply, save, observed, identity }
}
const read = () => database.transaction(storage.readDiscoveryRegistry)
const begin = () =>
    database.transaction((tx) => beginLegacyFeatureHandoffInTransaction(tx, source, installationId))
const abort = () =>
    database.transaction((tx) => abortLegacyFeatureHandoffInTransaction(tx, domain, installationId))
const part = (sequence: number) =>
    database.transaction((tx) =>
        readLegacyFeatureHandoffPartInTransaction(tx, domain, installationId, sequence),
    )

integrationTest(
    'the encrypted journal emits only the ordered four-field ownership projection in bounded parts',
    async () => {
        const owners = Array.from({ length: 1024 }, (_, id) => ({
            key: id.toString(16).padStart(64, '0'),
            sourceId: 'name:service-' + id,
            hostId: DISCOVERY_HOST,
            containerId: 'b'.repeat(64),
            domains: ['private.example.com'],
            error: null,
            state: 'detached' as const,
        }))
        await setup({ owners: owners.toReversed() })
        const offered = await begin()
        expect(offered).toMatchObject({ owner: 'handoff', partCount: 8 })
        expect(await begin()).toEqual(offered)
        const parts = await Promise.all(Array.from({ length: 8 }, (_, index) => part(index)))
        expect(parts.flat()).toEqual(
            owners.map(({ key, sourceId, hostId, state }) => ({ key, sourceId, hostId, state })),
        )
        await abort()
        await expect(part(0)).rejects.toMatchObject({ code: 'not_found' })
    },
)

const officialId = 'rentnerproxy.docker-discovery'
const handoffPath = '/platform/v1/legacy-handoffs/docker-discovery'
const planPath = '/platform/v1/docker-discovery/plan'
const observationsPath = '/platform/v1/docker-discovery/observations'
const applyPath = '/platform/v1/docker-discovery/apply'
const scanPath = '/platform/v1/docker-discovery/scan'
const bindingsPath = '/platform/v1/docker-discovery/scan-bindings'
const reconcilePath = '/platform/v1/docker-discovery/reconcile'
const bridge = 'test-discovery-bridge'
async function provider(appId = officialId, allowInventory = true) {
    const fixture = await setup({}, appId)
    const { identity, actor, observed } = fixture
    const leaseExpiresAt = new Date(Date.now() + 120_000)
    const versions = { platformApi: '1.1.0', appProtocol: '1.1.0', uiBridge: '1.3.0' }
    await database.transaction(async (transaction) => {
        await registerAppRuntimeGenerationInTransaction(transaction, {
            identity,
            leaseExpiresAt,
            providerProfiles: [domain],
            versions,
            hasUi: true,
            capabilities: [APP_DOCKER_INVENTORY_CAPABILITY],
        })
        await replaceAppRuntimeGrantsInTransaction(transaction, identity, [
            {
                capability: APP_RUNTIME_SUPPORT_CAPABILITIES.provider,
                resourceId: domain,
                allowService: true,
            },
            {
                capability: APP_DOCKER_INVENTORY_CAPABILITY,
                resourceId: APP_DOCKER_CONNECTION_ID,
                allowService: allowInventory,
            },
        ])
        await activateAppRuntimeGenerationInTransaction(transaction, identity, leaseExpiresAt)
    })
    const gateway = createAppRuntimeGateway(
        bridge,
        new AbortController().signal,
        executeAppRuntimeCall,
    )
    const headers = {
        Authorization: 'Bearer ' + bridge,
        'X-App-Installation': identity.installationId,
        'X-App-Generation': String(identity.generation),
        'X-RentnerProxy-App-Id': identity.appId,
        'X-RentnerProxy-App-Uid': String(identity.uid),
    }
    const send = async (path: string, body?: unknown, key?: string) =>
        gateway(
            new Request('http://localhost' + path, {
                method: body === undefined && !key ? 'GET' : 'POST',
                headers: {
                    ...headers,
                    ...(key && { 'Idempotency-Key': key }),
                    ...(body !== undefined && { 'Content-Type': 'application/json' }),
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            }),
        )
    const page = { installationId, generation: 1, route: 'overview' }
    const candidate = discoveryCandidate({ domains: ['adopt-' + actor + '.example.com'] })
    observed.snapshot.candidates = [candidate]
    const enable = async () =>
        asBackendActor(actor, async () => {
            const { management, previewToken } = await getDiscoveryOverviewService(page)
            expect(management).toMatchObject({
                ownership: 'app',
                canConfigure: true,
                enabled: false,
            })
            return changeDiscoveryService(
                { action: 'enable', expectedRevision: management.revision, previewToken },
                page,
            )
        })
    return { ...fixture, send, enable, candidate, versions, headers, gateway }
}

integrationTest(
    'the official app only receives facts from the same complete approved plan',
    async () => {
        const { send, enable, observed, candidate, apply } = await provider()
        expect((await send(observationsPath)).status).toBe(403)
        const { digest } = (await (
            await send(handoffPath + '/begin', undefined, 'begin')
        ).json()) as { digest: string }
        expect((await send(handoffPath + '/commit', { digest }, 'commit')).status).toBe(200)
        const paused = { state: 'paused', digest }
        expect(await (await send(observationsPath)).json()).toEqual(paused)
        await enable()
        // This vector is also consumed by the packaged Rust app's socket test.
        Object.assign(candidate, {
            sourceId: 'compose:demo/web',
            domains: ['demo.test'],
            target: { scheme: 'http', address: '10.0.0.2', port: 8080, network: 'front' },
        })
        const { cursor, snapshot } = observed
        const fact = {
            containerId: candidate.containerId,
            source: { kind: 'compose', project: 'demo', service: 'web' },
            domains: candidate.domains,
            scheme: 'http',
            port: 'valid',
            network: 'valid',
            target: candidate.target,
            running: true,
            paused: false,
            restarting: false,
            unsupportedLabel: false,
            unsupportedOrchestrator: false,
            certificate: 'absent',
            accessPolicy: 'absent',
            tlsServerName: 'absent',
        } as const
        const scan = { cursor, configuration: snapshot.configuration, facts: [fact] }
        const observations = spyOn(dockerDiscoveryController, 'observations').mockResolvedValue(
            scan,
        )
        const plan = (await (await send(planPath)).json()) as {
            revision: number
            previewToken: string
        }
        expect(await (await send(observationsPath)).json()).toEqual({
            state: 'active',
            version: 1,
            digest,
            connectionId: APP_DOCKER_CONNECTION_ID,
            connectorRevision: 1,
            endpointHash: discoveryEndpointHash(endpoint),
            revision: plan.revision,
            previewToken: plan.previewToken,
            candidateDigest: '35d8765cf7897f3c2c27d1668911cec2cfae5750c00d6f3657a031485901be5f',
            facts: [fact],
        })
        observations.mockResolvedValueOnce({
            ...scan,
            cursor: { ...cursor, generation: cursor.generation + 1 },
        })
        expect((await send(observationsPath)).status).toBe(409)
        observations.mockResolvedValueOnce({
            ...scan,
            cursor: { ...cursor, runtimeId: 'b'.repeat(32) },
        })
        expect((await send(observationsPath)).status).toBe(409)
        observations.mockResolvedValueOnce({
            ...scan,
            configuration: { ...scan.configuration, revision: 2 },
        })
        expect((await send(observationsPath)).status).toBe(409)
        observations.mockResolvedValueOnce({ ...scan, facts: [] })
        expect((await send(observationsPath)).status).toBe(409)
        observations.mockResolvedValueOnce({
            ...scan,
            facts: [{ ...fact, containerId: 'b'.repeat(64) }],
        })
        expect((await send(observationsPath)).status).toBe(409)
        snapshot.stale = true
        expect(await (await send(observationsPath)).json()).toEqual(paused)
        expect(observations).toHaveBeenCalledTimes(6)
        expect(apply).not.toHaveBeenCalled()
    },
)

integrationTest(
    'the app selects observed keys without a legacy plan and the broker fences every change',
    async () => {
        const { send, enable, observed, candidate, watch, apply } = await provider()
        expect((await send(scanPath)).status).toBe(403)
        expect((await send(bindingsPath)).status).toBe(403)
        const { digest } = (await (
            await send(handoffPath + '/begin', undefined, 'begin')
        ).json()) as { digest: string }
        expect((await send(handoffPath + '/commit', { digest }, 'commit')).status).toBe(200)
        expect(await (await send(scanPath)).json()).toEqual({ state: 'paused', digest })
        expect((await send(bindingsPath)).status).toBe(409)
        await enable()
        const { cursor, snapshot } = observed
        const fact = {
            containerId: candidate.containerId,
            source: { kind: 'compose', project: 'example', service: 'app' },
            domains: candidate.domains,
            scheme: 'http',
            port: 'valid',
            network: 'valid',
            target: candidate.target,
            running: true,
            paused: false,
            restarting: false,
            unsupportedLabel: false,
            unsupportedOrchestrator: false,
            certificate: 'absent',
            accessPolicy: 'absent',
            tlsServerName: 'absent',
        } as const
        const scan = { cursor, configuration: snapshot.configuration, facts: [fact] }
        const observations = spyOn(dockerDiscoveryController, 'observations').mockResolvedValue(
            scan,
        )
        const readScan = async () =>
            (await (await send(scanPath)).json()) as {
                [field: string]: unknown
                revision: number
                previewToken: string
            }
        const initial = await readScan()
        expect(initial).toEqual({
            state: 'active',
            version: 2,
            digest,
            connectionId: APP_DOCKER_CONNECTION_ID,
            connectorRevision: 1,
            endpointKind: 'origin',
            endpointHash: discoveryEndpointHash(endpoint),
            revision: expect.any(Number),
            previewToken: expect.stringMatching(/^[a-f0-9]{64}$/u),
            facts: [fact],
            bindings: [],
            pending: false,
        })
        const key = discoverySourceKey(endpoint, 'compose:example/app')
        const select = ({ revision, previewToken }: typeof initial, keys: string[] = [key]) => ({
            revision,
            previewToken,
            keys,
        })
        expect((await send(reconcilePath, { ...select(initial), hostId: 'other' })).status).toBe(
            400,
        )
        expect((await send(reconcilePath, select(initial, ['f'.repeat(64)]))).status).toBe(409)
        expect((await send(applyPath, select(initial))).status).toBe(409)
        expect(await (await send(reconcilePath, select(initial, []))).json()).toEqual({
            attempted: 0,
            pending: false,
        })
        observations.mockResolvedValueOnce({ ...scan, facts: [{ ...fact, paused: true }] })
        expect((await send(reconcilePath, select(initial))).status).toBe(409)
        observations.mockResolvedValueOnce({
            ...scan,
            facts: [{ ...fact, domains: ['x'.repeat(1_048_576)] }],
        })
        expect((await send(scanPath)).status).toBe(413)
        watch.mockResolvedValueOnce(observed).mockResolvedValueOnce({
            ...observed,
            cursor: { ...cursor, generation: cursor.generation + 1 },
        })
        expect((await send(reconcilePath, select(initial))).status).toBe(409)
        expect((await read()).owners).toEqual([])
        expect(apply).not.toHaveBeenCalled()
        apply.mockResolvedValueOnce('pending')
        expect(await (await send(reconcilePath, select(initial))).json()).toEqual({
            attempted: 1,
            pending: true,
        })
        const owner = (await read()).owners[0]!
        ownedHosts.push(owner.hostId)
        expect((await send(reconcilePath, select(initial))).status).toBe(409)
        // Fit facts and bindings separately but exceed the combined budget by one byte.
        const pending = await readScan()
        const empty = { ...fact, domains: [''] }
        const budget = 1_048_576 - Buffer.byteLength(JSON.stringify({ ...pending, facts: [empty] }))
        const large = { ...scan, facts: [{ ...fact, domains: ['x'.repeat(budget + 1)] }] }
        observations.mockResolvedValue(large)
        const split = await readScan()
        expect(split).toMatchObject({ bindings: 'separate', pending: true })
        expect(await (await send(bindingsPath)).json()).toEqual({
            version: 2,
            previewToken: split.previewToken,
            bindings: [
                { key, hostId: owner.hostId, sourceId: 'compose:example/app', state: 'managed' },
            ],
        })
        expect(await (await send(reconcilePath, select(split, []))).json()).toEqual({
            attempted: 0,
            pending: false,
        })
        observations.mockResolvedValue(scan)
        const unchanged = await readScan()
        expect(unchanged).toMatchObject({
            bindings: [
                { key, hostId: owner.hostId, sourceId: 'compose:example/app', state: 'managed' },
            ],
        })
        expect(await (await send(reconcilePath, select(unchanged))).json()).toEqual({
            attempted: 1,
            pending: false,
        })
        snapshot.candidates = []
        observations.mockResolvedValue({ ...scan, facts: [] })
        expect(await (await send(reconcilePath, select(await readScan(), []))).json()).toEqual({
            attempted: 0,
            pending: false,
        })
        expect((await read()).owners[0]).toMatchObject({ state: 'orphaned', hostId: owner.hostId })
        expect(apply).toHaveBeenCalledTimes(2)
    },
)

integrationTest(
    'app maintenance announces a rejected reference without applying the proxy',
    async () => {
        const { send, candidate, enable, apply } = await provider()
        const { digest } = (await (
            await send(handoffPath + '/begin', undefined, 'begin')
        ).json()) as { digest: string }
        expect((await send(handoffPath + '/commit', { digest }, 'commit')).status).toBe(200)
        await enable()
        candidate.certificateId = crypto.randomUUID()
        const plan = (await (await send(planPath)).json()) as {
            revision: number
            previewToken: string
        }
        expect(plan).toMatchObject({ candidates: [], pending: true })
        const publish = spyOn(changes, 'publishApplicationChange')
        const { revision, previewToken } = plan
        const response = await send(applyPath, { revision, previewToken, keys: [] })
        expect(await response.json()).toEqual({ attempted: 0, pending: false })
        expect(await read()).toMatchObject({
            revision: revision + 1,
            results: [{ error: 'reference_invalid' }],
        })
        expect(apply).not.toHaveBeenCalled()
        expect(publish).toHaveBeenCalledWith(['docker-discovery', 'audit-logs'])
    },
)

integrationTest(
    'a provider grant alone cannot take over Discovery or read binding identities',
    async () => {
        const { send } = await provider(officialId, false)
        expect((await send(observationsPath)).status).toBe(403)
        expect((await send(handoffPath + '/begin', undefined, 'begin')).status).toBe(403)
        expect((await send(planPath)).status).toBe(403)
        expect((await read()).enabled).toBe(true)
    },
)
integrationTest(
    'a different provider with both grants cannot claim the official connection',
    async () => {
        const { send } = await provider('test.rival')
        expect((await send(observationsPath)).status).toBe(403)
        expect((await send(handoffPath)).status).toBe(403)
        expect((await send(handoffPath + '/begin', undefined, 'begin')).status).toBe(403)
    },
)
integrationTest(
    'the installed app adopts the same host, applies selected changes and preserves detached sources after stop',
    async () => {
        const { send, identity, actor, candidate, enable, apply, observed } = await provider()
        const worker = createDockerDiscoveryWorker()
        try {
            await worker.trigger()
            const [owner] = (await read()).owners
            if (!owner) throw new Error('Legacy worker did not create its host')
            ownedHosts.push(owner.hostId)
            const host = async () =>
                (await database.select().from(proxyHosts).where(eq(proxyHosts.id, owner.hostId)))[0]
            expect((await send(planPath)).status).toBe(403)
            const exported = (await (
                await send(handoffPath + '/begin', undefined, 'begin')
            ).json()) as { digest: string }
            expect(exported).toMatchObject({ state: 'exported', partCount: 2, offered: true })
            const { digest } = exported
            const header = await (
                await send(handoffPath + '/parts', { digest, sequence: 0 })
            ).json()
            expect(header).toEqual({
                sequence: 0,
                part: {
                    version: 1,
                    connectionId: APP_DOCKER_CONNECTION_ID,
                    connectorRevision: 1,
                    endpointHash: discoveryEndpointHash(endpoint),
                    enabled: true,
                    revision: 2,
                    ownerCount: 1,
                },
            })
            expect((await send(planPath)).status).toBe(403)
            expect((await send(handoffPath + '/commit', { digest }, 'commit')).status).toBe(200)
            expect((await send(handoffPath + '/commit', { digest }, 'commit')).status).toBe(200)
            expect(await read()).toMatchObject({
                enabled: false,
                actorUserId: null,
                owners: [owner],
            })
            expect(await (await send(planPath)).json()).toEqual({ state: 'paused', digest })
            await enable()
            candidate.target!.port = 9000
            await worker.trigger()
            expect((await host())?.forwardPort).toBe(8080)
            const plan = async () =>
                (await (await send(planPath)).json()) as {
                    revision: number
                    previewToken: string
                    candidates: { key: string }[]
                    pending: boolean
                }
            const current = await plan()
            expect(current).toMatchObject({
                candidates: [{ key: owner.key, hostId: owner.hostId }],
                digest,
            })
            expect(JSON.stringify(current)).not.toContain(endpoint)
            expect(JSON.stringify(current)).not.toContain(actor)
            const selection = {
                revision: current.revision,
                previewToken: current.previewToken,
                keys: [owner.key],
            }
            expect((await send(applyPath, { ...selection, hostId: owner.hostId })).status).toBe(400)
            expect(
                (await send(applyPath, { ...selection, keys: [owner.key, owner.key] })).status,
            ).toBe(400)
            expect((await send(applyPath, { ...selection, keys: ['a'.repeat(64)] })).status).toBe(
                409,
            )
            observed.snapshot.stale = true
            expect((await send(applyPath, selection)).status).toBe(409)
            observed.snapshot.stale = false
            candidate.target!.port = 9001
            expect((await send(applyPath, selection)).status).toBe(409)
            expect((await host())?.forwardPort).toBe(8080)
            candidate.target!.port = 9000
            spyOn(dockerDiscoveryController, 'status')
                .mockResolvedValueOnce(observed.snapshot)
                .mockResolvedValueOnce({ ...observed.snapshot, stale: true })
            expect((await send(applyPath, selection)).status).toBe(409)
            expect((await host())?.forwardPort).toBe(8080)
            apply.mockResolvedValueOnce('pending')
            expect(await (await send(applyPath, selection)).json()).toEqual({
                attempted: 1,
                pending: true,
            })
            expect((await send(applyPath, selection)).status).toBe(409)
            expect((await host())?.forwardPort).toBe(9000)
            const retry = await plan()
            expect(retry).toMatchObject({ candidates: [], pending: true })
            const settle = { revision: retry.revision, previewToken: retry.previewToken, keys: [] }
            const disconnect = new AbortController()
            const reconcile = runtime.reconcileProxyConfigurationService
            apply.mockImplementationOnce(
                Object.assign(
                    async (): Promise<'applied'> => {
                        disconnect.abort()
                        return 'applied'
                    },
                    {
                        start: reconcile.start,
                        stop: reconcile.stop,
                        checkDrift: reconcile.checkDrift,
                    },
                ),
            )
            const receipt = await executeAppRuntimeCall({
                operation: 'discoveryApply',
                credentials: { identity },
                body: settle,
                requestId: crypto.randomUUID(),
                signal: disconnect.signal,
                streamSignal: disconnect.signal,
            })
            expect(disconnect.signal.aborted).toBe(true)
            expect(await receipt.json()).toEqual({ attempted: 0, pending: false })
            expect(await read()).toMatchObject({ runtimeStatus: 'applied', owners: [owner] })
            await database.transaction((tx) =>
                revokeAppRuntimeGenerationInTransaction(tx, identity),
            )
            expect((await send(planPath)).status).toBe(401)
            const revision = (await read()).revision
            await asBackendActor(actor, () =>
                changeDiscoveryService({
                    action: 'detach',
                    key: owner.key,
                    expectedRevision: revision,
                }),
            )
            expect((await read()).owners).toMatchObject([
                { state: 'detached', hostId: owner.hostId },
            ])
            expect((await host())?.enabled).toBe(true)
        } finally {
            await worker.stop()
        }
    },
    20_000,
)

integrationTest(
    'an export or commit fences operator changes and a worker already collecting inventory',
    async () => {
        const { actor, registry, watch, save, apply, observed } = await setup()
        const worker = createDockerDiscoveryWorker()
        const check = async () => {
            const overview = await asBackendActor(actor, getDiscoveryOverviewService)
            expect(overview.management.enabled).toBe(false)
            await expect(
                asBackendActor(actor, () =>
                    changeDiscoveryService({ expectedRevision: 0, action: 'retry' }),
                ),
            ).rejects.toMatchObject({ code: 'conflict' })
            await expect(
                asBackendActor(actor, () =>
                    connectDiscoveryService({
                        expectedRevision: 0,
                        connectorRevision: 1,
                        endpoint,
                        acknowledgeRestore: false,
                    }),
                ),
            ).rejects.toMatchObject({ code: 'conflict' })
            await worker.trigger()
            expect(watch).toHaveBeenCalledTimes(1)
            expect(apply).not.toHaveBeenCalled()
            expect(save).not.toHaveBeenCalled()
            expect(await read()).toEqual(registry)
        }
        try {
            watch.mockImplementationOnce(async () => {
                await begin()
                return { ...observed, snapshot: discoverySnapshot() }
            })
            await worker.trigger()
            await check()
            const offered = await begin()
            if (offered.owner !== 'handoff') throw new Error('Expected export')
            await database.transaction((tx) =>
                commitLegacyFeatureHandoffInTransaction(tx, source, installationId, offered.digest),
            )
            await check()
        } finally {
            await worker.stop()
        }
    },
)

integrationTest('a pending runtime apply blocks the export until its durable receipt', async () => {
    const { apply } = await setup({ runtimeStatus: 'pending' })
    const reconcile = runtime.reconcileProxyConfigurationService
    const worker = createDockerDiscoveryWorker()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    apply.mockImplementation(
        Object.assign(
            async (): Promise<'applied'> => {
                entered.resolve()
                await release.promise
                return 'applied'
            },
            { start: reconcile.start, stop: reconcile.stop, checkDrift: reconcile.checkDrift },
        ),
    )
    const run = worker.trigger()
    try {
        await Promise.race([
            entered.promise,
            run.then(() => {
                throw new Error('Apply did not run')
            }),
        ])
        await expect(begin()).rejects.toMatchObject({ code: 'conflict' })
        release.resolve()
        await run
        expect((await read()).runtimeStatus).toBe('applied')
        expect(await begin()).toMatchObject({ owner: 'handoff' })
    } finally {
        release.resolve()
        await worker.stop()
    }
})

integrationTest(
    'a pause during apply requires a matching stable revision and never resumes host writes',
    async () => {
        const { actor, apply, watch } = await setup({ runtimeStatus: 'pending' })
        const worker = createDockerDiscoveryWorker()
        const reconcile = runtime.reconcileProxyConfigurationService
        apply.mockImplementation(
            Object.assign(
                async (): Promise<'applied'> => {
                    await asBackendActor(actor, () =>
                        changeDiscoveryService({ action: 'disable', expectedRevision: 0 }),
                    )
                    return 'applied'
                },
                { start: reconcile.start, stop: reconcile.stop, checkDrift: reconcile.checkDrift },
            ),
        )
        try {
            await worker.trigger()
            const paused = await read()
            expect(paused).toMatchObject({ enabled: false, runtimeStatus: 'pending', revision: 1 })
            const desired = await database.transaction(readProxyRuntimeSnapshot)
            const stable = spyOn(proxy, 'getStableProxyRuntimeStatus').mockResolvedValue(null)
            await expect(begin()).rejects.toMatchObject({ code: 'conflict' })
            stable.mockResolvedValue({
                available: true,
                running: true,
                activeRevision: 'stale',
                lastApplyAt: null,
            })
            await expect(begin()).rejects.toMatchObject({ code: 'conflict' })
            stable.mockResolvedValue({
                available: true,
                running: true,
                activeRevision: desired.revision,
                lastApplyAt: null,
            })
            expect(await begin()).toMatchObject({ owner: 'handoff' })
            await abort()
            await worker.trigger()
            expect(await read()).toEqual(paused)
            expect(watch).toHaveBeenCalledTimes(1)
            expect(apply).toHaveBeenCalledTimes(1)
        } finally {
            await worker.stop()
        }
    },
)

integrationTest(
    'the gate holds pre-start triggers and restarts a drained observer after each abort',
    async () => {
        const { watch } = await setup()
        const worker = createRestartableDiscoveryWorker()
        const starts: Promise<void>[] = []
        const gate = createLegacyFeatureWorkerGate(domain, {
            start: () => {
                starts.push(worker.start())
            },
            stop: () => worker.stop(),
        })
        const refresh = async () => {
            signalLegacyFeatureOwnership([domain])
            await gate.start()
        }
        try {
            await worker.trigger()
            await begin()
            await gate.start()
            await worker.trigger()
            expect(watch).not.toHaveBeenCalled()
            await abort()
            await refresh()
            await starts[0]
            expect(watch).toHaveBeenCalled()
            await begin()
            await refresh()
            watch.mockClear()
            await worker.trigger()
            expect(watch).not.toHaveBeenCalled()
            await abort()
            await refresh()
            await starts[1]
            expect(starts).toHaveLength(2)
            expect(watch).toHaveBeenCalled()
        } finally {
            await gate.stop()
        }
    },
)

integrationTest(
    'a failed receipt survives a reported stop failure and a fresh observer replays it',
    async () => {
        const { apply } = await setup({ runtimeStatus: 'pending' })
        const original = storage.writeDiscoveryRegistry
        const write = spyOn(storage, 'writeDiscoveryRegistry').mockImplementation(
            async (transaction, registry) => {
                if (registry.runtimeStatus === 'applied')
                    throw new Error('Simulated receipt failure')
                return original(transaction, registry)
            },
        )
        const worker = createRestartableDiscoveryWorker()
        try {
            await worker.start()
            await expect(worker.stop()).rejects.toBeInstanceOf(DiscoveryFinalizationError)
            expect((await read()).runtimeStatus).toBe('pending')
            write.mockRestore()
            await worker.stop()
            await worker.start()
            expect(apply).toHaveBeenCalledTimes(2)
            expect((await read()).runtimeStatus).toBe('applied')
        } finally {
            await worker.stop()
        }
    },
)
