import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CatalogSnapshot } from '../../../../web/src/lib/AppCatalog/contract.ts'

export const monitoringDomain = 'monitoring-handoff.invalid'
export const monitoringPort = 49152
export const monitoringStandbyPort = 49153
const domain = monitoringDomain
const appId = 'rentnerproxy.monitoring'
const archiveByPlatform = {
    'linux/amd64': '8185356fe17e12d3640a9376d901d425a4ea6edcc5b44b75f032211f0cb26266',
    'linux/arm64': '20f30a6b7828000a453401ba21c074182e5cbb81e65baaced992fa5a05b6d29f',
} as const

type Sql = (database: string, sql: string) => Promise<string>
type Native = (path: string, body: unknown) => Promise<{ status: number; body: unknown }>
type WaitFor = (
    label: string,
    timeoutMs: number,
    predicate: () => Promise<boolean>,
) => Promise<void>

export function pinnedMonitoringRelease(entries: CatalogSnapshot['entries'], platform: string) {
    assert.ok(platform === 'linux/amd64' || platform === 'linux/arm64')
    const version = '1.0.0'
    const archiveSha256 = archiveByPlatform[platform]
    const release = entries.find(
        (entry) =>
            entry.appId === appId &&
            entry.version === version &&
            entry.archiveSha256 === archiveSha256 &&
            entry.availability === 'available',
    )
    assert.ok(release, `the signed catalog offers pinned Monitoring ${version} for ${platform}`)
    return release
}

export async function seedLegacyMonitoring(sql: Sql) {
    const hostId = Bun.randomUUIDv7()
    const policyId = randomUUID()
    const observationId = randomUUID()
    const incidentId = randomUUID()
    await sql(
        'rentnerproxy',
        `BEGIN;
        INSERT INTO rentnerproxy.proxy_hosts (id, forward_scheme, forward_host, forward_port)
            VALUES ('${hostId}', 'http', '127.0.0.1', ${monitoringPort});
        INSERT INTO rentnerproxy.host_domains (proxy_host_id, domain)
            VALUES ('${hostId}', '${domain}');
        INSERT INTO rentnerproxy.host_check_policies (
            id, proxy_host_id, domain, enabled, interval_seconds, retention_days, sample_limit,
            next_check_at, lease_token, lease_expires_at
        ) VALUES (
            '${policyId}', '${hostId}', '${domain}', true, 120, 14, 123,
            now() + interval '10 minutes', uuidv7(), now() + interval '10 minutes'
        );
        INSERT INTO rentnerproxy.host_check_observations (
            id, policy_id, policy_version, checked_at, status, code, duration_ms, http_status
        ) SELECT '${observationId}', id, version, now() - interval '1 minute',
            'healthy', 'expected_status', 37, 200
            FROM rentnerproxy.host_check_policies WHERE id = '${policyId}';
        INSERT INTO rentnerproxy.host_check_incidents (
            id, policy_id, started_at, detected_at, recovery_started_at, recovered_at,
            failure_code, recovery_code, closed_reason, closed_at
        ) VALUES (
            '${incidentId}', '${policyId}', now() - interval '5 minutes',
            now() - interval '4 minutes', now() - interval '3 minutes', now() - interval '2 minutes',
            'upstream_timeout', 'expected_status', 'recovered', now() - interval '2 minutes'
        );
        COMMIT;`,
    )
    return { hostId, policyId, observationId, incidentId }
}

async function seedSessions(sql: Sql, installationId: string) {
    assert.match(installationId, /^[a-z0-9][a-z0-9_-]{0,63}$/u)
    const ownerId = randomUUID()
    const readerId = randomUUID()
    const ownerSession = randomUUID()
    const readerSession = randomUUID()
    const readerRole = randomUUID()
    await sql(
        'rentnerproxy',
        `BEGIN;
        INSERT INTO rentnerproxy.roles (key, name, is_system)
            VALUES ('owner', 'Owner', true) ON CONFLICT (key) DO NOTHING;
        INSERT INTO rentnerproxy.roles (id, key, name)
            VALUES ('${readerRole}', 'handoff-reader', 'Handoff reader');
        INSERT INTO rentnerproxy.users (id, display_name, email, status) VALUES
            ('${ownerId}', 'Fixture owner', 'owner@monitoring-handoff.invalid', 'active'),
            ('${readerId}', 'Fixture reader', 'reader@monitoring-handoff.invalid', 'active');
        INSERT INTO rentnerproxy.user_roles (user_id, role_id)
            SELECT '${ownerId}', id FROM rentnerproxy.roles WHERE key = 'owner';
        INSERT INTO rentnerproxy.user_roles (user_id, role_id) VALUES ('${readerId}', '${readerRole}');
        INSERT INTO rentnerproxy.permissions (key, name) VALUES
            ('app.access', 'Application access'), ('proxy_hosts.view', 'View proxy hosts')
            ON CONFLICT (key) DO NOTHING;
        INSERT INTO rentnerproxy.role_permissions (role_id, permission_id)
            SELECT '${readerRole}', id FROM rentnerproxy.permissions
            WHERE key IN ('app.access', 'proxy_hosts.view');
        INSERT INTO rentnerproxy.app_runtime_role_permissions (installation_id, role_id, key)
            VALUES ('${installationId}', '${readerRole}', 'monitoring-read');
        INSERT INTO rentnerproxy.sessions (id, user_id, token_hash, expires_at, oidc_proof) VALUES
            ('${ownerSession}', '${ownerId}', repeat('a', 64), now() + interval '15 minutes', NULL),
            ('${readerSession}', '${readerId}', repeat('b', 64), now() + interval '15 minutes', NULL);
        COMMIT;`,
    )
    return { ownerSession, readerSession, readerRole }
}

async function mintMonitoringView(
    native: Native,
    installationId: string,
    generation: number,
    sessionId: string,
    origin: string,
) {
    const { status, body } = await native('/v1/frames/mint', {
        installationId,
        generation,
        sessionId,
        expiresAt: Date.now() + 120_000,
        origin,
    })
    assert.equal(status, 200, 'the manager mints a generation-bound app frame')
    const token = (body as { frameToken?: string }).frameToken
    assert.ok(token)
    return (operation: string, payload: unknown) =>
        native(`/v1/apps/${installationId}/${generation}/operations/${operation}`, {
            sessionId,
            idempotencyKey: randomUUID(),
            binding: { kind: 'frame', token, origin },
            payload,
        })
}

function assertImportedHistory(
    history: Awaited<ReturnType<Native>>,
    observationId: string,
    incidentId: string,
) {
    assert.equal(history.status, 200, JSON.stringify(history.body))
    const { samples, outages } = history.body as {
        samples: { id: string; durationMs: number; httpStatus: number }[]
        outages: { id: string; failureCode: string; closedReason: string }[]
    }
    assert.ok(
        samples.some(
            ({ id, durationMs, httpStatus }) =>
                id === observationId && durationMs === 37 && httpStatus === 200,
        ),
    )
    assert.ok(
        outages.some(
            ({ id, failureCode, closedReason }) =>
                id === incidentId &&
                failureCode === 'upstream_timeout' &&
                closedReason === 'recovered',
        ),
    )
}

export async function verifyRestoredMonitoringHistory(
    sql: Sql,
    native: Native,
    fixture: Awaited<ReturnType<typeof seedLegacyMonitoring>>,
    installationId: string,
    generation: number,
    origin: string,
) {
    // Restore can discard sessions. Use a fresh fixture owner in the restored appliance.
    const ownerId = randomUUID()
    const sessionId = randomUUID()
    await sql(
        'rentnerproxy',
        `BEGIN;
        INSERT INTO rentnerproxy.roles (key, name, is_system)
            VALUES ('owner', 'Owner', true) ON CONFLICT (key) DO NOTHING;
        INSERT INTO rentnerproxy.users (id, display_name, email, status)
            VALUES ('${ownerId}', 'Offline fixture owner', '${ownerId}@monitoring-handoff.invalid', 'active');
        INSERT INTO rentnerproxy.user_roles (user_id, role_id)
            SELECT '${ownerId}', id FROM rentnerproxy.roles WHERE key = 'owner';
        INSERT INTO rentnerproxy.sessions (id, user_id, token_hash, expires_at, oidc_proof)
            VALUES ('${sessionId}', '${ownerId}', replace('${sessionId}${ownerId}', '-', ''),
                    now() + interval '15 minutes', NULL);
        COMMIT;`,
    )
    const request = await mintMonitoringView(native, installationId, generation, sessionId, origin)
    const { hostId, observationId, incidentId } = fixture
    assertImportedHistory(await request('get-host-history', { hostId }), observationId, incidentId)
}

export async function verifyMonitoringHandoff(
    sql: Sql,
    native: Native,
    waitFor: WaitFor,
    fixture: Awaited<ReturnType<typeof seedLegacyMonitoring>>,
    installationId: string,
    generation: number,
    uid: number,
    origin: string,
) {
    const { hostId, policyId, observationId, incidentId } = fixture
    const database = 'rp_app_' + uid
    const readAppHandoff = () =>
        sql(database, "SELECT value FROM app.app_state WHERE key = 'handoff.monitoring';")
    const readPlatformHandoff = () =>
        sql(
            'rentnerproxy',
            "SELECT installation_id || '|' || state || '|' || digest FROM rentnerproxy.legacy_feature_handoffs WHERE domain = 'monitoring';",
        )
    await waitFor('Monitoring to commit its imported legacy history', 90_000, async () => {
        const row = await readAppHandoff()
        if (!row) return false
        const handoff = JSON.parse(row) as { phase: string; digest: string; detail: unknown }
        assert.ok(
            handoff.phase !== 'failed' && handoff.phase !== 'refused',
            'Monitoring refused the configured handoff: ' + JSON.stringify(handoff.detail),
        )
        if (handoff.phase !== 'committed') return false
        const platform = await readPlatformHandoff()
        const [owner, state, digest] = platform.split('|')
        assert.equal(state, 'committed')
        assert.equal(owner, installationId)
        assert.match(digest ?? '', /^[a-f0-9]{64}$/u)
        assert.equal(handoff.digest, digest)
        return (
            (await sql(
                database,
                `SELECT host_id FROM app.proxy_hosts WHERE host_id = '${hostId}';`,
            )) === hostId
        )
    })

    const readPolicy = (schema: 'rentnerproxy' | 'app', db: string) =>
        sql(
            db,
            `SELECT concat_ws('|', id, domain, interval_seconds, retention_days, sample_limit, enabled::text, (lease_token IS NULL)::text)
              FROM ${schema}.host_check_policies WHERE id = '${policyId}';`,
        )
    const imported = [policyId, domain, 120, 14, 123, 'true', 'true'].join('|')
    assert.equal(
        await readPolicy('rentnerproxy', 'rentnerproxy'),
        imported,
        'commit clears the built-in lease',
    )
    assert.equal(await readPolicy('app', database), imported)

    const sessions = await seedSessions(sql, installationId)
    const mint = (sessionId: string, appGeneration = generation) =>
        mintMonitoringView(native, installationId, appGeneration, sessionId, origin)
    const owner = await mint(sessions.ownerSession)
    const reader = await mint(sessions.readerSession)
    const history = await owner('get-host-history', { hostId })
    assertImportedHistory(history, observationId, incidentId)
    assert.deepEqual(await reader('get-host-history', { hostId }), history)

    const expectedVersion = await sql(
        database,
        `SELECT version FROM app.host_check_policies WHERE id = '${policyId}';`,
    )
    assert.match(expectedVersion, /^[0-9a-f-]{36}$/u)
    const change = {
        hostId,
        expectedVersion,
        settings: {
            domain,
            enabled: false,
            intervalSeconds: 180,
            retentionDays: 14,
            sampleLimit: 123,
        },
    }
    assert.equal((await reader('save-host-policy', change)).status, 403)
    await sql(
        'rentnerproxy',
        `DELETE FROM rentnerproxy.role_permissions
         WHERE role_id = '${sessions.readerRole}' AND permission_id IN (
             SELECT id FROM rentnerproxy.permissions WHERE key = 'proxy_hosts.view'
         );`,
    )
    assert.equal((await reader('get-host-history', { hostId })).status, 403)
    const saved = await owner('save-host-policy', change)
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    const updatedPolicy = [policyId, domain, 180, 14, 123, 'false', 'true'].join('|')
    assert.equal(await readPolicy('app', database), updatedPolicy)
    assert.equal(
        await readPolicy('rentnerproxy', 'rentnerproxy'),
        imported,
        'the app policy write leaves retired legacy settings unchanged',
    )

    // Saving a policy may reset its own state; compare the exact history present at update time.
    const historyBeforeUpdate = await owner('get-host-history', { hostId })
    assert.deepEqual(historyBeforeUpdate, history)
    const appHandoff = await readAppHandoff()
    const platformHandoff = await readPlatformHandoff()
    const countSamples = async () =>
        Number(
            await sql(
                database,
                `SELECT count(*) FROM app.host_check_observations WHERE policy_id = '${policyId}';`,
            ),
        )
    let sampleCount = await countSamples()
    return async (updatedGeneration: number, reinstalled = false) => {
        const upgradedOwner = await mint(sessions.ownerSession, updatedGeneration)
        const currentHistory = await upgradedOwner('get-host-history', { hostId })
        const currentPolicy = await readPolicy('app', database)
        if (reinstalled) {
            assertImportedHistory(currentHistory, observationId, incidentId)
            assert.equal(
                currentPolicy.split('|').slice(0, -1).join('|'),
                [policyId, domain, 180, 14, 123, 'true'].join('|'),
            )
        } else {
            assert.deepEqual(currentHistory, historyBeforeUpdate)
            assert.equal(currentPolicy, updatedPolicy)
            // Enable checks through the newly signed backend before exercising lifecycle actions.
            const enabled = await upgradedOwner('save-host-policy', {
                hostId,
                expectedVersion: await sql(
                    database,
                    `SELECT version FROM app.host_check_policies WHERE id = '${policyId}';`,
                ),
                settings: { ...change.settings, enabled: true },
            })
            assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
        }
        await waitFor(
            'Monitoring to record a new local check',
            60_000,
            async () => (await countSamples()) > sampleCount,
        )
        sampleCount = await countSamples()
        assert.equal(await readAppHandoff(), appHandoff, 'the app does not import history again')
        assert.equal(
            await readPlatformHandoff(),
            platformHandoff,
            'the same installation owns the domain',
        )
    }
}

/** Capture the whole fixture policy, observations and incidents at a lifecycle boundary. */
export async function readMonitoringState(
    sql: Sql,
    uid: number,
    policyId: string,
    requireDue = false,
) {
    const saved = await sql(
        'rp_app_' + uid,
        `SELECT jsonb_build_object(
            'policy', to_jsonb(p),
            'observations', (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id)
                FROM app.host_check_observations o WHERE o.policy_id = p.id),
            'incidents', (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id)
                FROM app.host_check_incidents i WHERE i.policy_id = p.id)
        ) FROM app.host_check_policies p WHERE p.id = '${policyId}' AND p.enabled
          ${requireDue ? 'AND p.next_check_at <= clock_timestamp()' : ''};`,
    )
    assert.ok(saved, 'the installation retains the enabled policy and its history')
    return JSON.parse(saved) as {
        policy: { version: string }
        observations: { id: string }[]
        incidents: { id: string }[]
    }
}

/** Compare the stored policy, schedule and observation identity while no app lease is live. */
export async function readStoppedMonitoringState(
    sql: Sql,
    installationId: string,
    uid: number,
    policyId: string,
) {
    assert.match(installationId, /^[a-z0-9][a-z0-9_-]{0,63}$/u)
    assert.equal(
        await sql(
            'rentnerproxy',
            `SELECT count(*) FROM rentnerproxy.app_runtime_generations
             WHERE installation_id = '${installationId}' AND state IN ('preparing', 'active');`,
        ),
        '0',
        'the stopped Monitoring installation has no live runtime generation',
    )
    return readMonitoringState(sql, uid, policyId, true)
}
