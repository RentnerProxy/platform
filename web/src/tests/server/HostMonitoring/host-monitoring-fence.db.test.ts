import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { LEGACY_HANDOFF_LIMITS } from '@/config/legacy-handoff.config.ts'
import {
    appRuntimeInstallations,
    hostCheckIncidents,
    hostCheckObservations,
    hostCheckPolicies,
    hostDomains,
    legacyFeatureHandoffs,
    proxyHosts,
    users,
} from '@/db/schema.ts'
import { appProviderProfiles } from '@/server/AppRuntime/contract.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import { getDatabaseUrl } from '@/server/env.server.ts'
import { invalidateHostMonitoringForHostsInTransaction } from '@/server/HostMonitoring/host-monitoring.repository.ts'
import {
    lockLegacyFeatureDomain,
    shareLegacyFeatureDomain,
} from '@/server/LegacyHandoff/ownership.server.ts'

const enabled = process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' && getDatabaseUrl() !== null
const integrationTest = enabled ? test : test.skip
const marker = 'monitoring-fence.invalid'
const installationId = randomUUID()
let actorId: string | undefined

async function seedArchive(configuredBy?: string) {
    const { db } = await import('@/db/index.ts')
    const proxyHostId = Bun.randomUUIDv7()
    const domain = `fence-${proxyHostId}.example.test`
    const checkedAt = new Date(Date.now() - 60_000)
    return db.transaction(async (transaction) => {
        await transaction.insert(proxyHosts).values({
            id: proxyHostId,
            forwardScheme: 'http',
            forwardHost: marker,
            forwardPort: 8080,
        })
        await transaction.insert(hostDomains).values({ proxyHostId, domain })
        const [policy] = await transaction
            .insert(hostCheckPolicies)
            .values({
                proxyHostId,
                domain,
                configuredBy,
                enabled: true,
                state: 'unhealthy',
                failureThreshold: 1,
                failureCount: 1,
                failureStartedAt: checkedAt,
                lastCheckedAt: checkedAt,
                lastOutcome: 'unhealthy',
                lastCode: 'upstream_timeout',
                contextProof: 'sha256:' + 'a'.repeat(64),
                contextRevision: 'sha256:' + 'b'.repeat(64),
            })
            .returning()
        if (!policy) throw new Error('Missing historical host policy')
        await transaction.insert(hostCheckObservations).values({
            policyId: policy.id,
            policyVersion: policy.version,
            checkedAt,
            status: 'unhealthy',
            code: 'upstream_timeout',
        })
        await transaction.insert(hostCheckIncidents).values({
            policyId: policy.id,
            startedAt: checkedAt,
            detectedAt: checkedAt,
            failureCode: 'upstream_timeout',
        })
        return policy
    })
}

async function archiveRows(policyId: string) {
    const { db } = await import('@/db/index.ts')
    const [policies, observations, incidents] = await Promise.all([
        db.select().from(hostCheckPolicies).where(eq(hostCheckPolicies.id, policyId)),
        db.select().from(hostCheckObservations).where(eq(hostCheckObservations.policyId, policyId)),
        db.select().from(hostCheckIncidents).where(eq(hostCheckIncidents.policyId, policyId)),
    ])
    return { policies, observations, incidents }
}

/** A begin's domain lock, held until the test commits or rolls it back, like a begin's export. */
function holdBegin() {
    const held = Promise.withResolvers<void>()
    const decided = Promise.withResolvers<boolean>()
    const done = getAuthDatabase()
        .transaction(async (transaction) => {
            await transaction.execute(sql`select set_config('lock_timeout', '10000ms', true)`)
            await lockLegacyFeatureDomain(transaction, 'monitoring')
            held.resolve()
            if (!(await decided.promise)) throw new Error('begin rolled back')
            await transaction.insert(legacyFeatureHandoffs).values({
                domain: 'monitoring',
                installationId,
                state: 'exported',
                digest: 'a'.repeat(64),
                partCount: 0,
            })
        })
        .catch((error: unknown) => {
            held.reject(error)
            if (!(error instanceof Error && error.message === 'begin rolled back')) throw error
        })
    // A test that waits for the lock instead of `held` still sees the failure through `done`.
    held.promise.catch(() => undefined)
    let decidedOnce = false
    const decide = (commit: boolean) => {
        decidedOnce = true
        decided.resolve(commit)
    }
    return {
        held: held.promise,
        done,
        commit: () => decide(true),
        rollBack: () => decide(false),
        /** Roll back a begin nobody decided, and wait for its transaction to end. */
        settle: async () => {
            if (!decidedOnce) decide(false)
            await done.catch(() => undefined)
        },
    }
}

/** A platform writer inside the domain, so a begin has to queue behind it. */
function holdWriter() {
    const held = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const done = getAuthDatabase()
        .transaction(async (transaction) => {
            await shareLegacyFeatureDomain(transaction, 'monitoring')
            held.resolve()
            await released.promise
        })
        .catch((error: unknown) => {
            held.reject(error)
            throw error
        })
    held.promise.catch(() => undefined)
    return {
        held: held.promise,
        done,
        release: () => released.resolve(),
        /** Release the writer and wait for its transaction to end. */
        settle: async () => {
            released.resolve()
            await done.catch(() => undefined)
        },
    }
}

/** Wait until a session queues for the monitoring domain lock in the mode. */
async function awaitLockWaiter(mode: 'ExclusiveLock' | 'ShareLock') {
    const { db } = await import('@/db/index.ts')
    const key = appProviderProfiles.indexOf('monitoring')
    for (let attempt = 0; attempt < 200; attempt += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Poll the lock table until the waiters appear.
        const [state] = await db.execute<{ waiting: number }>(sql`
            select count(*)::integer as waiting from pg_locks
            where locktype = 'advisory' and not granted and mode = ${mode}
                and classid = (${LEGACY_HANDOFF_LIMITS.advisoryLockClass})::oid
                and objid = (${key})::oid and objsubid = 2`)
        if (Number(state?.waiting ?? 0) > 0) return
        // oxlint-disable-next-line no-await-in-loop -- See above.
        await Bun.sleep(10)
    }
    throw new Error('No session queued for the monitoring domain lock')
}

describe('historical monitoring archive', () => {
    beforeAll(async () => {
        if (!enabled) return
        const { db } = await import('@/db/index.ts')
        const [held] = await db
            .select({ domain: legacyFeatureHandoffs.domain })
            .from(legacyFeatureHandoffs)
            .where(eq(legacyFeatureHandoffs.domain, 'monitoring'))
        if (held) throw new Error('Another monitoring handoff exists; use an isolated database.')
        await db.insert(appRuntimeInstallations).values({
            id: installationId,
            appId: 'test.monitoring-fence',
            uid: 20_000 + Math.floor(Math.random() * 39_000),
        })
    })

    afterAll(async () => {
        if (!enabled) return
        const { db } = await import('@/db/index.ts')
        await db
            .delete(appRuntimeInstallations)
            .where(eq(appRuntimeInstallations.id, installationId))
    })

    afterEach(async () => {
        if (!enabled) return
        const { db } = await import('@/db/index.ts')
        await db
            .delete(legacyFeatureHandoffs)
            .where(eq(legacyFeatureHandoffs.installationId, installationId))
        await db.delete(proxyHosts).where(eq(proxyHosts.forwardHost, marker))
        if (actorId) await db.delete(users).where(eq(users.id, actorId))
        actorId = undefined
    })

    for (const queued of [false, true]) {
        integrationTest(
            `host invalidation waits for a ${queued ? 'queued' : 'running'} begin and applies after rollback`,
            async () => {
                const policy = await seedArchive()
                const before = await archiveRows(policy.id)
                const writer = queued ? holdWriter() : undefined
                let begin: ReturnType<typeof holdBegin> | undefined
                let reset: Promise<void> | undefined
                try {
                    if (writer) await writer.held
                    begin = holdBegin()
                    if (queued) await awaitLockWaiter('ExclusiveLock')
                    else await begin.held
                    reset = getAuthDatabase().transaction((transaction) =>
                        invalidateHostMonitoringForHostsInTransaction(
                            transaction,
                            [policy.proxyHostId],
                            'monitoring_disabled',
                        ),
                    )
                    reset.catch(() => undefined)
                    await awaitLockWaiter('ShareLock')
                    expect(await archiveRows(policy.id)).toEqual(before)
                    writer?.release()
                    begin.rollBack()
                    await begin.done
                    await reset
                } finally {
                    await Promise.all([writer?.settle(), begin?.settle()])
                    await Promise.allSettled([reset])
                }
                const after = await archiveRows(policy.id)
                expect(after.policies[0]?.version).not.toBe(policy.version)
                expect(after.policies[0]).toMatchObject({ state: 'unknown', failureCount: 0 })
                expect(after.incidents).toMatchObject([{ closedReason: 'monitoring_disabled' }])
                expect(after.observations).toEqual(before.observations)
            },
            30_000,
        )
    }

    integrationTest(
        'a begin that publishes its export keeps waiting host invalidations out of the archive',
        async () => {
            const policy = await seedArchive()
            const before = await archiveRows(policy.id)
            const invalidate = () =>
                getAuthDatabase().transaction((transaction) =>
                    invalidateHostMonitoringForHostsInTransaction(transaction, [
                        policy.proxyHostId,
                    ]),
                )
            const begin = holdBegin()
            let reset: Promise<void> | undefined
            try {
                await begin.held
                reset = invalidate()
                reset.catch(() => undefined)
                await awaitLockWaiter('ShareLock')
                begin.commit()
                await begin.done
                await reset
                // A second mutation starts with the published export already in the journal.
                await invalidate()
                expect(await archiveRows(policy.id)).toEqual(before)
            } finally {
                await begin.settle()
                await Promise.allSettled([reset])
            }
        },
        30_000,
    )

    integrationTest(
        'the archive enforces its SQL bounds, paired state and single open incident',
        async () => {
            const { db } = await import('@/db/index.ts')
            actorId = randomUUID()
            await db.insert(users).values({
                id: actorId,
                displayName: 'Monitoring archive fixture',
                email: `${actorId}@monitoring-fence.invalid`,
                status: 'active',
            })
            const policy = await seedArchive(actorId)
            for (const changes of [
                { intervalSeconds: 29 },
                { timeoutMs: 10_001 },
                { expectedStatus: 99 },
                { failureThreshold: 0 },
                { recoveryThreshold: 21 },
                { retentionDays: 31 },
                { sampleLimit: 9 },
                { incidentLimit: 0 },
                { failureCount: 0 },
                { leaseToken: randomUUID() },
                { contextProof: null },
            ]) {
                // oxlint-disable-next-line no-await-in-loop -- Each constraint is checked in its own transaction.
                await expect(
                    db
                        .update(hostCheckPolicies)
                        .set(changes)
                        .where(eq(hostCheckPolicies.id, policy.id))
                        .execute(),
                ).rejects.toThrow()
            }
            const now = new Date()
            await expect(
                db
                    .insert(hostCheckIncidents)
                    .values({
                        policyId: policy.id,
                        startedAt: now,
                        detectedAt: now,
                        failureCode: 'upstream_timeout',
                    })
                    .execute(),
            ).rejects.toThrow()
            await db.delete(users).where(eq(users.id, actorId))
            actorId = undefined
            expect((await archiveRows(policy.id)).policies[0]?.configuredBy).toBeNull()
            await db.delete(proxyHosts).where(eq(proxyHosts.id, policy.proxyHostId))
            expect(await archiveRows(policy.id)).toEqual({
                policies: [],
                observations: [],
                incidents: [],
            })
        },
    )
})
