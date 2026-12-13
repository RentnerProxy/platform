import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CatalogSnapshot } from '../../../../web/src/lib/AppCatalog/contract.ts'
import { discoveryRegistrySchema } from '../../../../web/src/lib/DockerDiscovery/management.ts'
import { dockerDiscoverySnapshotSchema } from '../../../../web/src/lib/DockerDiscovery/validation.ts'
import type { DiscoveryTools } from './app-offline-restore.ts'
import { mintAppView } from './app-frame.ts'

const appId = 'rentnerproxy.docker-discovery'
const pinnedInventory = {
    'linux/amd64': '707d53988622f035270d74f6415191f888118e3f2cf04d52a397841bac66e4bd',
    'linux/arm64': 'bc7e87c9fae1cd8b805969d91c6750638b9032d8c6686ae993c5ce59ddd255e5',
} as const
const setting = 'docker_discovery_management_v1'
const endpoint = 'http://127.0.0.1:23273'
const sourceId = 'label:fixture'
const hash = (value: unknown) =>
    new Bun.CryptoHasher('sha256').update(JSON.stringify(value)).digest('hex')

// This is an unprivileged peer on the disposable appliance's loopback interface.
// No published port, host Docker socket, host credentials or real container inventory.
const mockDocker = String.raw`
const watches = new Set()
const event = new TextEncoder()
let port = 18087
setInterval(async () => {
    const next = Number(await Bun.file('/tmp/port.fixture').text().catch(() => '18087'))
    if (next === port) return
    port = next
    const update = JSON.stringify({
        Type: 'container', Action: 'update', Actor: { ID: 'a'.repeat(64) },
        timeNano: Date.now() * 1_000_000,
    })
    for (const stream of watches) {
        try { stream.enqueue(event.encode(update + '\n')) }
        catch { watches.delete(stream) }
    }
}, 250)
Bun.serve({
    hostname: '127.0.0.1', port: 23273, idleTimeout: 0,
    fetch(request) {
        if (request.method !== 'GET') return new Response(null, {status: 405})
        const path = new URL(request.url).pathname
        if (path === '/v1.47/events') {
            let current
            return new Response(new ReadableStream({
                start(stream) {
                    current = stream
                    watches.add(stream)
                    stream.enqueue(event.encode('\n'))
                },
                cancel() { watches.delete(current) },
            }), {headers: {'content-type': 'application/json'}})
        }

        const Id = (port === 18087 ? 'a' : port === 18088 ? 'b' : 'c').repeat(64)
        const Labels = {
            'rentnerproxy.enable': 'true', 'rentnerproxy.id': 'fixture',
            'rentnerproxy.domains': 'fixture.example.com',
            'rentnerproxy.port': String(port), 'rentnerproxy.network': 'fixture',
        }
        if (path === '/v1.47/containers/json') return Response.json(port ? [{Id, Labels}] : [])
        if (port && path === '/v1.47/containers/' + Id + '/json') {
            return Response.json({
                Id, Name: '/fixture', Config: {Labels},
                State: {Running: true, Paused: false, Restarting: false},
                HostConfig: {NetworkMode: 'fixture'},
                NetworkSettings: {Networks: {fixture: {IPAddress: '172.30.255.42', GlobalIPv6Address: ''}}},
            })
        }
        return new Response(null, {status: 404})
    },
})
`

async function seedExisting(
    tools: DiscoveryTools,
    container: string,
    hostId: string,
    actorId: string,
) {
    const { appController, docker, waitFor, psql } = tools
    await docker([
        'exec',
        '--detach',
        '--user',
        '10002:10002',
        container,
        'bun',
        '--no-env-file',
        '-e',
        mockDocker,
    ])
    const response = await appController(
        container,
        '/discovery/docker/config',
        {
            expectedRevision: 0,
            actorUserId: actorId,
            configuration: { enabled: true, endpoint },
            acknowledgeRestore: false,
        },
        'PUT',
    )
    assert.equal(response.status, 200)
    const snapshot = async () => {
        const result = await appController(container, '/discovery/docker/status')
        assert.equal(result.status, 200)
        return dockerDiscoverySnapshotSchema.parse(result.body)
    }
    await waitFor('the synthetic Docker upstream', 35_000, async () => {
        const state = await snapshot()
        if (state.status !== 'ready' || state.candidates.length !== 1) return false
        assert.equal(state.candidates[0]?.sourceId, sourceId)
        assert.equal(state.candidates[0]?.target?.port, 18087)
        return true
    })
    const endpointHash = hash(endpoint)
    const registry = discoveryRegistrySchema.parse({
        version: 1,
        revision: 1,
        enabled: true,
        actorUserId: actorId,
        connectorRevision: (await snapshot()).configuration.revision,
        endpointHash,
        runtimeStatus: 'applied',
        error: null,
        owners: [
            {
                key: hash([endpointHash, sourceId]),
                sourceId,
                hostId,
                containerId: 'a'.repeat(64),
                domains: ['fixture.example.com'],
                state: 'managed',
                error: null,
            },
        ],
        results: [],
    })
    await psql(
        container,
        'rentnerproxy',
        `BEGIN;
        INSERT INTO rentnerproxy.roles (key,name,is_system) VALUES ('owner','Owner',true) ON CONFLICT (key) DO NOTHING;
        INSERT INTO rentnerproxy.users (id,display_name,email,status) VALUES ('${actorId}','Fixture owner','owner@handoff.invalid','active');
        INSERT INTO rentnerproxy.user_roles (user_id,role_id) SELECT '${actorId}',id FROM rentnerproxy.roles WHERE key='owner';
        INSERT INTO rentnerproxy.proxy_hosts(id,forward_scheme,forward_host,forward_port,enabled,force_https,verify_upstream_tls) VALUES ('${hostId}','http','172.30.255.42',18087,false,false,true);
        INSERT INTO rentnerproxy.host_domains(proxy_host_id,domain) VALUES ('${hostId}','fixture.example.com');
        INSERT INTO rentnerproxy.system_settings (key,value) VALUES ('${setting}','${JSON.stringify(registry)}'::jsonb)
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value;
        COMMIT;`,
    )
}

async function verifyInventory(
    tools: DiscoveryTools,
    container: string,
    installationId: string,
    actorId: string,
    offline: boolean,
) {
    const { psql, postAppUi, currentInstallation, publicOrigin } = tools
    const sessionId = randomUUID()
    await psql(
        container,
        'rentnerproxy',
        `INSERT INTO rentnerproxy.sessions (id, user_id, token_hash, expires_at, oidc_proof)
     VALUES ('${sessionId}', '${actorId}', replace('${sessionId}${actorId}', '-', ''), now() + interval '15 minutes', NULL);`,
    )
    const { generation } = await currentInstallation(container, installationId)
    const request = await mintAppView(
        (path, body) => postAppUi(container, path, body),
        installationId,
        generation,
        sessionId,
        publicOrigin,
    )
    const inventory = await request('read-inventory', { connectionId: 'platform-docker' })
    assert.equal(inventory.status, 200, 'native inventory read')
    const body = inventory.body as {
        connectionId: string
        status: string
        candidates: { sourceId: string }[]
    }
    assert.equal(body.connectionId, 'platform-docker')
    if (offline) {
        assert.ok(['paused', 'disabled'].includes(body.status))
        assert.deepEqual(body.candidates, [])
    } else {
        assert.equal(body.status, 'ready')
        assert.equal(body.candidates[0]?.sourceId, sourceId)
    }
}

export async function exerciseDiscoveryHandoff(
    tools: DiscoveryTools,
    container: string,
    platform: string,
    catalog: CatalogSnapshot,
) {
    assert.ok(platform === 'linux/amd64' || platform === 'linux/arm64')
    const {
        docker,
        psql,
        waitFor,
        installApp,
        postAppUi,
        currentInstallation,
        expectedRelease,
        updateApp,
        runningRelease,
        executeLifecycle,
        readyCatalog,
        approveGrants,
    } = tools
    const hostId = Bun.randomUUIDv7()
    const actorId = Bun.randomUUIDv7()
    const registry = async (id: string) =>
        discoveryRegistrySchema.parse(
            JSON.parse(
                await psql(
                    id,
                    'rentnerproxy',
                    `SELECT value FROM rentnerproxy.system_settings WHERE key='${setting}';`,
                ),
            ),
        )
    const hosts = (id: string) =>
        psql(
            id,
            'rentnerproxy',
            "SELECT id || '|' || forward_port FROM rentnerproxy.proxy_hosts ORDER BY id;",
        )
    const owner = (id: string) =>
        psql(
            id,
            'rentnerproxy',
            "SELECT installation_id || '|' || state FROM rentnerproxy.legacy_feature_handoffs WHERE domain = 'docker-discovery';",
        )
    const port = (value: number) =>
        docker([
            'exec',
            '--user',
            '10002:10002',
            container,
            'bun',
            '--no-env-file',
            '-e',
            `await Bun.write('/tmp/port.fixture','${value}')`,
        ])
    const advance = async (value: number, expected: number, state: 'managed' | 'orphaned') => {
        await port(value)
        await waitFor('the same Docker host to become ' + state, 65_000, async () => {
            const current = await registry(container)
            return (
                (await hosts(container)) === hostId + '|' + expected &&
                current.owners.length === 1 &&
                current.owners[0]?.hostId === hostId &&
                current.owners[0].state === state &&
                current.runtimeStatus === 'applied'
            )
        })
    }

    const prior = catalog.entries.find(
        (entry) =>
            entry.appId === appId &&
            entry.version === '0.1.2' &&
            entry.archiveSha256 === pinnedInventory[platform] &&
            entry.availability === 'available',
    )
    assert.ok(prior, 'the signed catalog offers the pinned inventory-only app')
    await seedExisting(tools, container, hostId, actorId)
    const installationId = await installApp(container, prior)
    const installation = await currentInstallation(container, installationId)
    assert.equal(installation.updateRequiresApproval, true)
    assert.ok(installation.update)
    assert.equal(await owner(container), '')
    const declined = await postAppUi(container, '/v1/catalog/lifecycle', {
        installationId,
        action: 'update',
        expected: expectedRelease(installation),
        target: installation.update,
    })
    assert.equal(declined.status, 422, 'provider access needs a separate owner decision')
    assert.deepEqual(
        expectedRelease(await currentInstallation(container, installationId)),
        expectedRelease(installation),
    )
    assert.equal(await owner(container), '')
    assert.equal((await registry(container)).actorUserId, actorId)
    const { target, updatedGeneration } = await updateApp(container, installation)
    const release = { appId, ...target }
    await waitFor(
        'the signed Docker Discovery handoff',
        60_000,
        async () => (await owner(container)) === installationId + '|committed',
    )
    await verifyInventory(tools, container, installationId, actorId, false)
    const transferred = await registry(container)
    assert.equal(transferred.enabled, false)
    assert.equal(transferred.actorUserId, null)
    assert.equal(transferred.owners.length, 1)
    assert.equal(transferred.owners[0]?.hostId, hostId)
    assert.equal(await hosts(container), hostId + '|18087')
    // Seed a new operator decision after confirming the old grant did not transfer.
    const rearmed = {
        ...transferred,
        actorUserId: actorId,
        enabled: true,
        revision: transferred.revision + 1,
    }
    await psql(
        container,
        'rentnerproxy',
        `UPDATE rentnerproxy.system_settings SET value='${JSON.stringify(rearmed)}'::jsonb WHERE key='${setting}' AND (value->>'revision')::bigint=${transferred.revision};`,
    )
    await advance(18088, 18088, 'managed')
    await advance(0, 18088, 'orphaned')
    const active = await currentInstallation(container, installationId)
    const baseline = await registry(container)
    const noWrite = async (value: number) => {
        await port(value)
        await waitFor('the updated Docker peer', 25_000, async () => {
            const response = await tools.appController(container, '/discovery/docker/status')
            assert.equal(response.status, 200)
            const state = dockerDiscoverySnapshotSchema.parse(response.body)
            return (
                state.status === 'ready' &&
                !state.stale &&
                state.candidates[0]?.target?.port === value
            )
        })
        // Leave time for an incorrect fallback to perform its next reconciliation.
        await Bun.sleep(11_000)
        assert.equal(
            await psql(
                container,
                'rentnerproxy',
                `SELECT count(*) FROM rentnerproxy.app_runtime_generations WHERE installation_id='${installationId}' AND state IN ('active', 'preparing');`,
            ),
            '0',
        )
        assert.equal(await hosts(container), hostId + '|18088')
        assert.deepEqual(await registry(container), baseline)
        assert.equal(await owner(container), installationId + '|committed')
    }
    await executeLifecycle(container, {
        action: 'deactivate',
        installationId,
        expected: expectedRelease(active),
    })
    const disabled = await currentInstallation(container, installationId)
    assert.equal(disabled.state, 'disabled')
    await noWrite(18091)
    await executeLifecycle(container, {
        action: 'uninstall',
        installationId,
        expected: expectedRelease(disabled),
        confirmedProviderDependencies: ['docker-discovery'],
    })
    const removed = await currentInstallation(container, installationId)
    assert.equal(removed.state, 'removed')
    await noWrite(18092)
    const signed = (await readyCatalog(container)).entries.find(
        (entry) =>
            entry.appId === appId &&
            entry.version === target.version &&
            entry.archiveSha256 === target.archiveSha256 &&
            entry.availability === 'available',
    )
    assert.ok(signed)
    await port(18089)
    await executeLifecycle(container, {
        action: 'reinstall',
        installationId,
        expected: expectedRelease(removed),
        target,
        approval: approveGrants(signed),
    })
    assert.deepEqual(await runningRelease(container, installationId), release)
    await advance(18089, 18089, 'managed')

    return {
        installationId,
        evidence: {
            platform,
            previousRelease: { appId, version: prior.version, archiveSha256: prior.archiveSha256 },
            release,
            generation: { before: installation.generation, after: updatedGeneration },
            providerApprovalRequired: true,
            legacyGrantRetired: true,
            hostPreserved: true,
            disabledAndRemovedWritesStopped: true,
        },
        async verifyRestore(restored: string, markFirstRestore = false) {
            const readName = () =>
                psql(
                    restored,
                    'rentnerproxy',
                    `SELECT display_name FROM rentnerproxy.users WHERE id='${actorId}';`,
                )
            assert.equal(await readName(), 'Fixture owner')
            assert.equal(await docker(['exec', restored, 'ls', '/sys/class/net']), 'lo')
            assert.deepEqual(await runningRelease(restored, installationId), release)
            assert.equal(await owner(restored), installationId + '|committed')
            assert.equal(await hosts(restored), hostId + '|18089')
            const restoredRegistry = await registry(restored)
            assert.equal(restoredRegistry.owners.length, 1)
            assert.equal(restoredRegistry.owners[0]?.hostId, hostId)
            await verifyInventory(tools, restored, installationId, actorId, true)
            if (markFirstRestore) {
                // The second restore must undo a durable local change to prove replacement.
                await psql(
                    restored,
                    'rentnerproxy',
                    `UPDATE rentnerproxy.users SET display_name = 'After restore' WHERE id='${actorId}';`,
                )
                assert.equal(await readName(), 'After restore')
            }
        },
    }
}
