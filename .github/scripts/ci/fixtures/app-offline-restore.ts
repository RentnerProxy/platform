// oxlint-disable no-await-in-loop -- The probe drives one appliance after another.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { waitForSmoke } from '../../../../scripts/smoke/wait.ts'
import type { z } from 'zod'
import { PORTABLE_APP_BACKUP_VERSION } from '../../../../web/src/config/compatibility.config.ts'
import {
    catalogInstallInputSchema,
    catalogInstallSchema,
    catalogLifecycleInputSchema,
    catalogLifecycleSchema,
    catalogSnapshotSchema,
    type CatalogSnapshot,
} from '../../../../web/src/lib/AppCatalog/contract.ts'
import {
    grantApproval,
    grantDraft,
    grantDraftComplete,
} from '../../../../web/src/lib/AppCatalog/grantApproval.ts'
import { exerciseDiscoveryHandoff } from './app-discovery-handoff.ts'
import {
    monitoringDomain,
    monitoringPort,
    monitoringStandbyPort,
    pinnedMonitoringRelease,
    readMonitoringState,
    readStoppedMonitoringState,
    seedLegacyMonitoring,
    verifyMonitoringHandoff,
    verifyRestoredMonitoringHistory,
} from './app-monitoring-handoff.ts'

const monitoringId = 'rentnerproxy.monitoring'
const managerSocket = '/run/rentnerproxy/app-ui/web.sock'
const publicOrigin = 'https://management.offline-restore.invalid'
const webUser = '10002:10002'
const repositoryRoot = resolve(import.meta.dir, '../../../..')
const execute = promisify(execFile)

const [image, outputPath, mode] = process.argv.slice(2)
assert.ok(image && outputPath, 'Expected an appliance image and an evidence directory')
assert.ok(
    mode === undefined || mode === '--handoff-only' || mode === '--discovery',
    'Unexpected fixture mode',
)
const output = outputPath
const handoffOnly = mode === '--handoff-only'

// Host credentials must never reach the appliances or their Compose interpolation.
const environment: NodeJS.ProcessEnv = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1' }
for (const name of Object.keys(environment))
    if (
        /^(?:SMTP_|PUBLIC_ORIGIN$|PROXY_|RENTNERPROXY_|APP_ENCRYPTION_KEY$|DATABASE_URL$|POSTGRES_)/u.test(
            name,
        )
    )
        delete environment[name]

async function run(file: string, args: string[], timeout = 60_000, env = environment) {
    const { stdout } = await execute(file, args, {
        cwd: repositoryRoot,
        env,
        maxBuffer: 16 * 1024 * 1024,
        timeout,
        windowsHide: true,
    })
    return stdout.trim()
}

const docker = (args: string[], timeout?: number) => run('docker', args, timeout)

async function waitFor(label: string, timeoutMs: number, predicate: () => Promise<boolean>) {
    await waitForSmoke(predicate, {
        timeoutMs,
        intervalMs: 2_000,
        // Assertions are final. Command failures can be a restarting manager or appliance.
        retryOnError: (error) => !(error instanceof assert.AssertionError),
        timeoutError: () => new Error('Timed out waiting for ' + label),
    })
}

async function createTarget(root: string, name: string, offline: boolean) {
    const directory = join(root, name)
    await mkdir(directory)
    const compose = (await readFile(join(repositoryRoot, 'docker-compose.yml'), 'utf8')).replaceAll(
        '\r\n',
        '\n',
    )
    // The probe reaches the appliances with docker exec. Published host ports could collide.
    const ports = /\n {8}ports:\n(?: {12}- .+\n)+/u
    assert.match(compose, ports)
    const file = join(directory, 'docker-compose.yml')
    await writeFile(file, compose.replace(ports, offline ? '\n        network_mode: none\n' : '\n'))
    await writeFile(
        join(directory, '.env'),
        [
            'RENTNERPROXY_IMAGE=' + image,
            'PUBLIC_ORIGIN=' + publicOrigin,
            'PROXY_TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128',
            'SMTP_HOST=smtp.offline-restore.invalid',
            'SMTP_PORT=587',
            'SMTP_SECURE=false',
            'SMTP_USER=offline-restore',
            'SMTP_PASSWORD=offline-restore-' + randomUUID(),
            'SMTP_FROM=RentnerProxy <noreply@offline-restore.invalid>',
            '',
        ].join('\n'),
    )
    const project = 'rp-offline-restore-' + name + '-' + randomUUID().slice(0, 8)
    const env = {
        ...environment,
        COMPOSE_ENV_FILES: join(directory, '.env'),
        RENTNERPROXY_COMPOSE_FILE: file,
    }
    return {
        project,
        env,
        compose: (args: string[], timeout?: number) =>
            run(
                'docker',
                ['compose', '--project-name', project, '--file', file, ...args],
                timeout,
                env,
            ),
    }
}

type Target = Awaited<ReturnType<typeof createTarget>>

async function healthyAppliance(target: Target) {
    const id = await target.compose(['ps', '--all', '--quiet', 'rentnerproxy'])
    assert.match(id, /^[a-f0-9]{12,64}$/u, 'the appliance container exists')
    try {
        await waitFor('a healthy appliance', 300_000, async () => {
            const state = await docker([
                'inspect',
                '--format',
                '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}',
                id,
            ])
            assert.notEqual(state.split('|')[0], 'exited', 'the appliance exited')
            return state === 'running|healthy'
        })
    } catch (error) {
        console.error(await docker(['logs', '--tail', '80', id]).catch(() => ''))
        throw error
    }
    return id
}

async function catalog(container: string, body?: unknown) {
    const args = ['exec', '--user', webUser, container, 'curl', '--silent', '--show-error']
    args.push('--fail-with-body', '--max-time', '20', '--unix-socket', managerSocket)
    if (body !== undefined)
        args.push(
            '--header',
            'Content-Type: application/json',
            '--data-binary',
            JSON.stringify(body),
        )
    args.push('http://localhost/v1/catalog' + (body === undefined ? '' : '/install'))
    return JSON.parse(await docker(args)) as unknown
}

const snapshot = async (container: string) => catalogSnapshotSchema.parse(await catalog(container))

async function postAppUi(container: string, path: string, body: unknown) {
    const marker = 'fixture-http-status:'
    const response = await docker([
        'exec',
        '--user',
        webUser,
        container,
        'curl',
        '--disable',
        '--silent',
        '--show-error',
        '--max-time',
        '20',
        '--unix-socket',
        managerSocket,
        '--header',
        'Content-Type: application/json',
        '--data-binary',
        JSON.stringify(body),
        '--write-out',
        '\n' + marker + '%{http_code}',
        'http://localhost' + path,
    ])
    const separator = response.lastIndexOf(marker)
    assert.ok(separator >= 0)
    const status = Number(response.slice(separator + marker.length))
    const payload = response.slice(0, separator).trim()
    return { status, body: payload ? (JSON.parse(payload) as unknown) : null }
}

const order = (version: string) => version.split('.').map(Number)

function newestRelease(entries: CatalogSnapshot['entries']) {
    const releases = entries.filter(
        (entry) =>
            entry.appId === monitoringId &&
            entry.availability === 'available' &&
            /^\d+\.\d+\.\d+$/u.test(entry.version),
    )
    releases.sort((left, right) => {
        const a = order(left.version)
        const b = order(right.version)
        return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!
    })
    const release = releases.at(-1)
    assert.ok(release, 'the signed catalog offers an installable Monitoring release')
    return release
}

async function runningRelease(container: string, installationId: string) {
    let installation: CatalogSnapshot['installations'][number] | undefined
    await waitFor('the running app installation', 180_000, async () => {
        installation = (await snapshot(container)).installations.find(
            (entry) => entry.installationId === installationId,
        )
        assert.notEqual(installation?.state, 'recoveryRequired', 'the app requires recovery')
        return installation?.state === 'running'
    })
    assert.ok(installation)
    return {
        appId: installation.appId,
        version: installation.version,
        archiveSha256: installation.archiveSha256,
    }
}

function approveGrants({ grants, permissionKeys }: CatalogSnapshot['entries'][number]) {
    const draft = grantDraft(grants, permissionKeys)
    for (const item of draft) item.allHosts = item.allHostsAvailable
    assert.ok(grantDraftComplete(draft), 'the app grant approval is complete')
    return grantApproval(draft)
}

async function executeLifecycle(
    container: string,
    request: z.infer<typeof catalogLifecycleInputSchema>,
) {
    const response = await postAppUi(container, '/v1/catalog/lifecycle', request)
    assert.equal(response.status, 202, request.action + ' ' + JSON.stringify(response.body))
    assert.equal(catalogLifecycleSchema.parse(response.body).status, 'pending')
    await waitFor('App lifecycle action ' + request.action, 120_000, async () => {
        const { lifecycle } = await snapshot(container)
        if (!lifecycle) return false
        assert.equal(lifecycle.action, request.action)
        assert.equal(lifecycle.installationId, request.installationId)
        assert.notEqual(lifecycle.status, 'failed', JSON.stringify(lifecycle))
        return lifecycle.status === 'succeeded'
    })
}

function expectedRelease(installation: CatalogSnapshot['installations'][number]) {
    const { generation, version, archiveSha256 } = installation
    return { generation, version, archiveSha256 }
}

async function currentInstallation(container: string, installationId: string) {
    const entry = (await snapshot(container)).installations.find(
        (installation) => installation.installationId === installationId,
    )
    assert.ok(entry, 'the original installation identity is retained')
    return entry
}

async function readyCatalog(container: string) {
    let catalogState: CatalogSnapshot | undefined
    await waitFor('the signed app catalog', 240_000, async () => {
        catalogState = await snapshot(container)
        return catalogState.state === 'ready'
    })
    assert.ok(catalogState)
    return catalogState
}

async function updateApp(container: string, previous: CatalogSnapshot['installations'][number]) {
    const { appId } = previous
    const { entries, installations } = await readyCatalog(container)
    const installation = installations.find(
        (entry) => entry.installationId === previous.installationId,
    )
    assert.ok(installation)
    assert.equal(installation.state, 'running')
    assert.deepEqual(expectedRelease(installation), expectedRelease(previous))
    const { installationId, generation, version, archiveSha256, update: target } = installation
    assert.ok(target, 'the manager offers a compatible app update')
    const targetRelease = entries.find(
        (release) =>
            release.appId === appId &&
            release.version === target.version &&
            release.archiveSha256 === target.archiveSha256 &&
            release.availability === 'available',
    )
    assert.ok(targetRelease, 'the exact update is available in the signed catalog')
    const request = catalogLifecycleInputSchema.parse({
        installationId,
        action: 'update',
        expected: { generation, version, archiveSha256 },
        target,
        ...(installation.updateRequiresApproval && { approval: approveGrants(targetRelease) }),
    })
    await executeLifecycle(container, request)
    assert.deepEqual(await runningRelease(container, installationId), { appId, ...target })
    const updated = (await snapshot(container)).installations.find(
        (entry) => entry.installationId === installationId,
    )
    assert.ok(updated && updated.generation > generation, 'the update starts a new generation')
    return { target, updatedGeneration: updated.generation }
}

async function exerciseMonitoringLifecycle(
    container: string,
    installationId: string,
    uid: number,
    fixture: Awaited<ReturnType<typeof seedLegacyMonitoring>>,
    verifyGeneration: Awaited<ReturnType<typeof verifyMonitoringHandoff>>,
) {
    const installation = await currentInstallation(container, installationId)
    const sql = (database: string, statement: string) => psql(container, database, statement)
    const runningState = () => readMonitoringState(sql, uid, fixture.policyId)
    // The first scheduled check has committed, with a full interval before the next one.
    const beforeStop = await runningState()
    await executeLifecycle(container, {
        action: 'deactivate',
        installationId,
        expected: expectedRelease(installation),
    })
    const disabled = await currentInstallation(container, installationId)
    assert.equal(disabled.state, 'disabled')
    assert.deepEqual(
        await runningState(),
        beforeStop,
        'deactivation preserves policy, schedule and history',
    )
    const stoppedState = () =>
        readStoppedMonitoringState(sql, installationId, uid, fixture.policyId)
    await sql(
        'rp_app_' + uid,
        `UPDATE app.host_check_policies SET next_check_at = clock_timestamp()
         WHERE id = '${fixture.policyId}';`,
    )
    const saved = await stoppedState()
    await verifyProxyAndDiagnostics(container, sql, fixture.hostId)
    assert.deepEqual(
        await stoppedState(),
        saved,
        'proxy health and diagnostics run without Monitoring jobs',
    )

    await executeLifecycle(container, {
        action: 'uninstall',
        installationId,
        expected: expectedRelease(disabled),
        confirmedProviderDependencies: ['monitoring'],
    })
    const removed = await currentInstallation(container, installationId)
    assert.equal(removed.state, 'removed')
    assert.deepEqual(
        await stoppedState(),
        saved,
        'uninstall retains the exact policy and observations',
    )
    assert.equal(
        await proxyReply(container),
        'monitoring-standby',
        'proxy still serves after uninstall',
    )

    const { version, archiveSha256 } = installation
    const listing = await readyCatalog(container)
    const retained = listing.installations.find((entry) => entry.installationId === installationId)
    assert.ok(retained)
    assert.equal(retained.state, 'removed')
    assert.deepEqual(expectedRelease(retained), expectedRelease(removed))
    const release = listing.entries.find(
        (entry) =>
            entry.appId === monitoringId &&
            entry.version === version &&
            entry.archiveSha256 === archiveSha256 &&
            entry.availability === 'available',
    )
    assert.ok(release, 'the removed Monitoring release is available for reinstall')
    await executeLifecycle(container, {
        action: 'reinstall',
        installationId,
        expected: expectedRelease(removed),
        target: { version, archiveSha256 },
        approval: approveGrants(release),
    })
    assert.deepEqual(await runningRelease(container, installationId), {
        appId: monitoringId,
        version,
        archiveSha256,
    })
    const reinstalled = await currentInstallation(container, installationId)
    assert.ok(reinstalled.generation > installation.generation)
    await verifyGeneration(reinstalled.generation, true)
    const resumed = await runningState()
    assert.equal(resumed.policy.version, saved.policy.version)
    for (const collection of ['observations', 'incidents'] as const) {
        const ids = new Set(resumed[collection].map(({ id }) => id))
        for (const row of saved[collection]) {
            assert.ok(ids.has(row.id), 'reinstall retains every saved row in ' + collection)
        }
    }
    const previousSamples = new Set(saved.observations.map(({ id }) => id))
    assert.ok(
        resumed.observations.some(({ id }) => !previousSamples.has(id)),
        'a fresh observation was recorded after reinstall',
    )
}

async function proxyReply(container: string) {
    return docker([
        'exec',
        container,
        'curl',
        '--disable',
        '--silent',
        '--show-error',
        '--max-time',
        '3',
        '--header',
        'Host: ' + monitoringDomain,
        'http://127.0.0.1:8080/',
    ])
}

async function appController(
    container: string,
    path: string,
    body?: unknown,
    method: 'POST' | 'PUT' = 'POST',
) {
    return JSON.parse(
        await docker([
            'exec',
            '--user',
            '10001:10001',
            container,
            'bun',
            '--no-env-file',
            '-e',
            `const token = (await Bun.file('/run/rentnerproxy/controller-token/value').text()).trim();
            const headers = {authorization: 'Bearer ' + token, 'content-type': 'application/json'};
            const body = ${JSON.stringify(body === undefined ? null : JSON.stringify(body))};
            const response = await fetch('http://127.0.0.1:8081/internal/v1' + ${JSON.stringify(path)}, {
                headers, signal: AbortSignal.timeout(6000),
                ...(body === null ? {} : {method: ${JSON.stringify(method)}, body}),
            });
            process.stdout.write(JSON.stringify({status: response.status, body: await response.json()}));`,
        ]),
    ) as { status: number; body: unknown }
}

async function verifyProxyAndDiagnostics(
    container: string,
    sql: (database: string, statement: string) => Promise<string>,
    hostId: string,
) {
    // Serve two loopback backends inside the disposable appliance. Caddy alone switches backends
    // when the primary's health endpoint fails. Compose teardown stops the fixture processes.
    await docker([
        'exec',
        '--detach',
        '--user',
        webUser,
        container,
        'bun',
        '--no-env-file',
        '-e',
        `let healthy = true;
        Bun.serve({ hostname: '127.0.0.1', port: ${monitoringPort}, fetch(request) {
            switch (new URL(request.url).pathname) {
                case '/health': return new Response(null, {status: healthy ? 200 : 503});
                case '/fail-primary': healthy = false; return new Response('failed');
                default: return new Response('monitoring-primary');
            }
        } });
        Bun.serve({ hostname: '127.0.0.1', port: ${monitoringStandbyPort}, fetch(request) {
            return new URL(request.url).pathname === '/health' ? new Response(null) :
                new Response('monitoring-standby');
        } });`,
    ])
    const pool = {
        policy: 'first',
        members: [monitoringPort, monitoringStandbyPort].map((port) => ({
            host: '127.0.0.1',
            port,
        })),
        failover: {
            active: {
                path: '/health',
                intervalSeconds: 5,
                timeoutSeconds: 1,
                fails: 2,
                passes: 2,
                expectedStatus: 200,
            },
        },
    }
    await sql(
        'rentnerproxy',
        `UPDATE rentnerproxy.proxy_hosts
         SET upstream_pool = '${JSON.stringify(pool)}'::jsonb WHERE id = '${hostId}';`,
    )
    // The existing one-member route can already serve the primary, so wait for the full
    // pool to reach the running controller before starting the failover check.
    await waitFor('the active Monitoring fixture upstream pool', 95_000, async () => {
        const { status, body } = await appController(container, `/proxy/hosts/${hostId}/upstreams`)
        return status === 200 && (body as { members?: unknown[] }).members?.length === 2
    })
    await waitFor(
        'the primary proxy route with Monitoring disabled',
        15_000,
        async () => (await proxyReply(container)) === 'monitoring-primary',
    )

    const runtime = await appController(container, '/proxy/status')
    assert.equal(runtime.status, 200)
    const { activeRevision } = runtime.body as { activeRevision: string }
    assert.match(activeRevision, /^sha256:[a-f0-9]{64}$/u)
    const diagnostic = await appController(container, '/diagnostics/domain', {
        hostType: 'proxy',
        hostId,
        domain: monitoringDomain,
        expectedRevision: activeRevision,
        upstreamOnly: true,
        timeoutMs: 2000,
    })
    assert.equal(diagnostic.status, 200)
    assert.partialDeepStrictEqual(diagnostic.body, {
        stages: {
            configuration: { code: 'configuration_active' },
            upstream: { code: 'upstream_responded' },
        },
    })
    assert.equal(
        await docker([
            'exec',
            container,
            'curl',
            '--disable',
            '--silent',
            '--show-error',
            '--max-time',
            '3',
            `http://127.0.0.1:${monitoringPort}/fail-primary`,
        ]),
        'failed',
    )
    await waitFor(
        'Caddy failover while Monitoring is disabled',
        30_000,
        async () => (await proxyReply(container)) === 'monitoring-standby',
    )
}

const psql = (container: string, database: string, sql: string) =>
    docker([
        'exec',
        container,
        'gosu',
        'postgres',
        'psql',
        '--no-psqlrc',
        '--no-password',
        '--host=/var/run/postgresql',
        '--username=postgres',
        '--quiet',
        '--tuples-only',
        '--no-align',
        '--set=ON_ERROR_STOP=1',
        '--dbname=' + database,
        '--command',
        sql,
    ])

const probeNotes = (container: string, uid: number) =>
    psql(
        container,
        'rp_app_' + uid,
        "SELECT string_agg(note, ',' ORDER BY id) FROM app.offline_restore_probe;",
    )

async function restore(target: Target, backup: string) {
    await run(
        process.execPath,
        [
            '--no-env-file',
            'scripts/production-restore.ts',
            '--project',
            target.project,
            '--input',
            backup,
            '--confirm-replace',
        ],
        900_000,
        target.env,
    )
    return healthyAppliance(target)
}

async function installApp(container: string, selectedRelease: CatalogSnapshot['entries'][number]) {
    const { appId, version, archiveSha256 } = selectedRelease
    const release = { appId, version, archiveSha256 }
    // Choose the same dynamic grants the Owner can approve in the catalog.
    const request = catalogInstallInputSchema.parse({
        ...release,
        approval: approveGrants(selectedRelease),
    })
    const submitted = catalogInstallSchema.parse(await catalog(container, request))
    assert.notEqual(submitted.status, 'failed', 'the manager accepts the app installation')
    let installationId = ''
    await waitFor('the app installation', 300_000, async () => {
        const install = (await snapshot(container)).install
        assert.notEqual(install?.status, 'failed', 'the app installation failed')
        if (install?.status === 'installed') installationId = install.installationId
        return installationId !== ''
    })
    assert.deepEqual(await runningRelease(container, installationId), release)
    return installationId
}

async function makeBackup(source: Target, installationId: string, uid?: number) {
    // The operator backup quiesces the running appliance and restarts it.
    const backups = join(root, 'backups')
    await run(
        process.execPath,
        [
            '--no-env-file',
            'scripts/production-backup.ts',
            '--project',
            source.project,
            '--output',
            backups,
        ],
        900_000,
        source.env,
    )
    const [entry, ...extra] = await readdir(backups)
    assert.ok(entry && extra.length === 0, 'the backup created one artifact')
    const backup = join(backups, entry)
    const metadata = JSON.parse(await readFile(join(backup, 'metadata.json'), 'utf8')) as {
        version?: number
        applications?: { installations?: { id?: string; uid?: number }[] }
    }
    assert.equal(metadata.version, PORTABLE_APP_BACKUP_VERSION)
    assert.deepEqual(
        metadata.applications?.installations?.map((installation) => ({
            id: installation.id,
            ...(uid !== undefined && { uid: installation.uid }),
        })),
        [{ id: installationId, ...(uid !== undefined && { uid }) }],
    )
    // Nothing of the source remains, so the restored target has only the backup.
    await source.compose(['down', '--volumes', '--remove-orphans'], 180_000)
    return { backup, backupVersion: metadata.version }
}

async function exerciseMonitoring(
    source: Target,
    container: string,
    catalogState: CatalogSnapshot,
) {
    const selectedRelease = handoffOnly
        ? pinnedMonitoringRelease(catalogState.entries, platform)
        : newestRelease(catalogState.entries)
    const { appId, version, archiveSha256 } = selectedRelease
    const release = { appId, version, archiveSha256 }
    const sourceSql = (database: string, statement: string) => psql(container, database, statement)
    const legacy = await seedLegacyMonitoring(sourceSql)
    const installationId = await installApp(container, selectedRelease)
    const databases = await psql(
        container,
        'postgres',
        "SELECT datname FROM pg_database WHERE datname ~ '^rp_app_[0-9]+$';",
    )
    const uid = Number(/^rp_app_(\d+)$/u.exec(databases)?.[1])
    assert.ok(Number.isSafeInteger(uid), 'Monitoring has exactly one app database')
    const installation = await currentInstallation(container, installationId)
    const verifyUpdatedGeneration = await verifyMonitoringHandoff(
        sourceSql,
        (path, body) => postAppUi(container, path, body),
        waitFor,
        legacy,
        installationId,
        installation.generation,
        uid,
        publicOrigin,
    )
    if (handoffOnly) {
        const { target, updatedGeneration } = await updateApp(container, installation)
        await verifyUpdatedGeneration(updatedGeneration)
        await exerciseMonitoringLifecycle(
            container,
            installationId,
            uid,
            legacy,
            verifyUpdatedGeneration,
        )
        await mkdir(output, { recursive: true })
        await writeFile(
            join(output, 'monitoring-handoff.json'),
            JSON.stringify(
                {
                    platform,
                    previousRelease: release,
                    release: { appId, ...target },
                    generation: { before: installation.generation, after: updatedGeneration },
                    historyImported: true,
                    historyPreservedAfterUpdate: true,
                    exclusiveOwnership: true,
                    permissionsVerified: true,
                    disabledAndRemovedDataPreserved: true,
                    proxyDiagnosticsAndFailoverWhileDisabled: true,
                    signedReinstallPreservedHistory: true,
                },
                null,
                4,
            ) + '\n',
        )
        console.log(
            `Monitoring ${version} migrated configured history and preserved it on update to ${target.version}`,
        )
    } else {
        const offline = await createTarget(root, 'offline', true)
        targets.push(offline)
        await exerciseOfflineRestore(
            source,
            offline,
            container,
            installationId,
            uid,
            release,
            legacy,
            output,
        )
    }
}

const discoveryTools = {
    docker,
    psql,
    waitFor,
    appController,
    currentInstallation,
    runningRelease,
    postAppUi,
    readyCatalog,
    installApp,
    updateApp,
    executeLifecycle,
    expectedRelease,
    approveGrants,
    publicOrigin,
}
export type DiscoveryTools = typeof discoveryTools

const platform = await docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image])
const root = await mkdtemp(join(tmpdir(), 'rentnerproxy-offline-restore-'))
const targets: Target[] = []
try {
    const source = await createTarget(root, 'source', false)
    targets.push(source)

    await source.compose(['up', '--detach'], 300_000)
    const container = await healthyAppliance(source)
    const catalogState = await readyCatalog(container)
    if (mode === '--discovery') {
        const { verifyRestore, installationId, evidence } = await exerciseDiscoveryHandoff(
            discoveryTools,
            container,
            platform,
            catalogState,
        )
        const offline = await createTarget(root, 'offline', true)
        targets.push(offline)
        const { backup, backupVersion } = await makeBackup(source, installationId)
        await verifyRestore(await restore(offline, backup), true)
        await verifyRestore(await restore(offline, backup))
        await mkdir(output, { recursive: true })
        await writeFile(
            join(output, 'discovery-handoff.json'),
            JSON.stringify(
                {
                    ...evidence,
                    backupVersion,
                    restoredWithoutNetwork: true,
                    replacedInPlace: true,
                },
                null,
                4,
            ) + '\n',
        )
        console.log(
            'Docker Discovery handed off the same host, updated it, and recovered twice offline',
        )
    } else await exerciseMonitoring(source, container, catalogState)
} finally {
    const leftovers: string[] = []
    for (const target of targets)
        await target
            .compose(['down', '--volumes', '--remove-orphans'], 180_000)
            .catch((error: unknown) => leftovers.push(target.project + ': ' + String(error)))
    // The backup holds the disposable appliance's keys and is never needed for cleanup.
    await rm(join(root, 'backups'), { force: true, recursive: true })
    if (leftovers.length === 0) await rm(root, { force: true, recursive: true })
    else {
        // Keep the Compose files to remove what is left. A teardown failure fails the
        // probe without hiding an earlier error.
        console.error('Could not remove ' + leftovers.join('\n') + '\nCompose files: ' + root)
        process.exitCode = 1
    }
}

async function exerciseOfflineRestore(
    source: Target,
    offline: Target,
    container: string,
    installationId: string,
    uid: number,
    release: Awaited<ReturnType<typeof runningRelease>>,
    fixture: Awaited<ReturnType<typeof seedLegacyMonitoring>>,
    outputDirectory: string,
) {
    await psql(
        container,
        'rp_app_' + uid,
        `SET ROLE rp_migrate_${uid}; ` +
            'CREATE TABLE app.offline_restore_probe (id integer PRIMARY KEY, note text NOT NULL); ' +
            "INSERT INTO app.offline_restore_probe VALUES (1, 'captured');",
    )

    const verifyOfflineHistory = async () => {
        const { generation } = await currentInstallation(container, installationId)
        await verifyRestoredMonitoringHistory(
            (database, statement) => psql(container, database, statement),
            (path, body) => postAppUi(container, path, body),
            fixture,
            installationId,
            generation,
            publicOrigin,
        )
    }

    const { backup, backupVersion } = await makeBackup(source, installationId, uid)
    container = await restore(offline, backup)
    assert.equal(
        await docker(['exec', container, 'ls', '/sys/class/net']),
        'lo',
        'the restored appliance has no network',
    )
    assert.deepEqual(await runningRelease(container, installationId), release)
    assert.equal(await probeNotes(container, uid), 'captured')
    await verifyOfflineHistory()
    console.log('Monitoring ' + release.version + ' restored and running without a network')

    // Restoring again replaces the installed app, its data and database in place.
    await psql(
        container,
        'rp_app_' + uid,
        "INSERT INTO app.offline_restore_probe VALUES (2, 'after restore');",
    )
    container = await restore(offline, backup)
    assert.deepEqual(await runningRelease(container, installationId), release)
    assert.equal(await probeNotes(container, uid), 'captured')
    await verifyOfflineHistory()
    console.log('Monitoring ' + release.version + ' replaced in place without a network')

    await mkdir(outputDirectory, { recursive: true })
    await writeFile(
        join(outputDirectory, 'monitoring-offline-restore.json'),
        JSON.stringify(
            {
                platform,
                release,
                backupVersion,
                restoredWithoutNetwork: true,
                replacedInPlace: true,
                restoredMonitoringHistoryServed: true,
                laterWritesRemoved: true,
            },
            null,
            4,
        ) + '\n',
    )
}
