import { afterEach, beforeAll, expect, mock, spyOn } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import {
    appRuntimeInstallations,
    legacyFeatureHandoffParts,
    legacyFeatureHandoffs,
    systemSettings,
} from '@/db/schema.ts'
import {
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
import { discoveryEndpointHash } from '@/server/Admin/DockerDiscovery/discovery-plan.ts'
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

const settingsKeys = ['docker_discovery_management_v1', PROXY_RUNTIME_SETTINGS_KEY]
const domain = 'docker-discovery'
const installationId = crypto.randomUUID()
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
            .delete(appRuntimeInstallations)
            .where(eq(appRuntimeInstallations.id, installationId))
        await transaction.delete(systemSettings).where(inArray(systemSettings.key, settingsKeys))
        if (saved.length) await transaction.insert(systemSettings).values(saved)
    })
    await cleanupBackendCoverage()
})
async function setup(overrides: Partial<DiscoveryRegistry> = {}) {
    const actor = await createBackendActor()
    spyOn(limiter, 'consumeRateLimit').mockResolvedValue({
        count: 1,
        limit: 10,
        remaining: 9,
        ttlMs: 60_000,
    })
    process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 63).toString('base64')
    await database.insert(appRuntimeInstallations).values({
        id: installationId,
        appId: 'test.discovery-handoff',
        uid: 20_000 + Math.floor(Math.random() * 39_000),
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
    return { actor, registry, watch, apply, save, observed }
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
