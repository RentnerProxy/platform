import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import {
    appRuntimeGenerations,
    appRuntimeInstallations,
    appRuntimeOperationRequests,
    appRuntimeOperations,
} from '@/db/schema.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import { APP_MESSAGE_RETENTION_MS } from '@/server/AppRuntime/messages.server.ts'
import { collectAppRuntimeHistory } from '@/server/AppRuntime/retention.server.ts'

const database = process.env.DATABASE_URL
const enabled =
    process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' &&
    database !== undefined &&
    new URL(database).pathname === '/rentnerproxy_upstream_test'

test.skipIf(!enabled)(
    'expires only completed app history and retains the generation fence',
    async () => {
        const now = new Date('2030-01-31T12:00:00.000Z')
        const old = new Date(now.getTime() - APP_MESSAGE_RETENTION_MS - 1)
        const recent = new Date(now.getTime() - 1_000)
        const installationId = 'retention-' + randomUUID()
        const closed = randomUUID()
        const legacy = randomUUID()
        const retained = randomUUID()
        const accepted = randomUUID()
        const running = randomUUID()
        const fixtureRows = [closed, legacy, retained, accepted, running] as const
        const rollback = new Error('roll back app retention fixture')
        await expect(
            getAuthDatabase().transaction(async (transaction) => {
                await transaction
                    .insert(appRuntimeInstallations)
                    .values({ id: installationId, appId: 'fixture.retention', uid: 59_997 })
                const base = {
                    installationId,
                    generation: 1,
                    input: sql`'{}'::jsonb`,
                    createdAt: old,
                }
                await transaction.insert(appRuntimeOperations).values([
                    {
                        ...base,
                        id: closed,
                        status: 'succeeded',
                        historyUpdatedAt: old,
                        requestId: 'closed',
                    },
                    { ...base, id: legacy, status: 'cancelled', requestId: 'legacy' },
                    {
                        ...base,
                        id: retained,
                        status: 'cancelled',
                        historyUpdatedAt: recent,
                        requestId: 'recent',
                    },
                    { ...base, id: accepted, status: 'accepted', requestId: 'accepted' },
                    {
                        ...base,
                        id: running,
                        status: 'running',
                        startedAt: old,
                        requestId: 'running',
                    },
                ])
                await transaction.insert(appRuntimeOperationRequests).values(
                    fixtureRows.map((operationId, index) => ({
                        installationId,
                        operationId,
                        keyHash: String(index).padStart(64, '0'),
                        payloadHash: 'a'.repeat(64),
                    })),
                )
                const generationBase = {
                    installationId,
                    leaseExpiresAt: old,
                    capabilities: sql`'[]'::jsonb`,
                    permissionKeys: sql`'[]'::jsonb`,
                }
                await transaction.insert(appRuntimeGenerations).values([
                    { ...generationBase, generation: 1, state: 'revoked', retiredAt: old },
                    { ...generationBase, generation: 2, state: 'revoked' },
                    { ...generationBase, generation: 3, state: 'revoked', retiredAt: recent },
                    { ...generationBase, generation: 4, state: 'preparing' },
                    { ...generationBase, generation: 5, state: 'active' },
                    { ...generationBase, generation: 6, state: 'revoked', retiredAt: old },
                ])
                const remainingOperations = () =>
                    transaction
                        .select()
                        .from(appRuntimeOperations)
                        .where(eq(appRuntimeOperations.installationId, installationId))
                const remainingReceipts = () =>
                    transaction
                        .select()
                        .from(appRuntimeOperationRequests)
                        .where(eq(appRuntimeOperationRequests.installationId, installationId))
                const remainingGenerations = () =>
                    transaction
                        .select()
                        .from(appRuntimeGenerations)
                        .where(eq(appRuntimeGenerations.installationId, installationId))
                        .orderBy(appRuntimeGenerations.generation)

                await collectAppRuntimeHistory(transaction, now)
                const operations = await remainingOperations()
                expect(operations.map((row) => row.id).toSorted()).toEqual(
                    [legacy, retained, accepted, running].toSorted(),
                )
                expect(operations.find((row) => row.id === legacy)?.historyUpdatedAt).toEqual(now)
                expect(
                    (await remainingReceipts()).map((row) => row.operationId).toSorted(),
                ).toEqual([legacy, retained, accepted, running].toSorted())
                const generations = await remainingGenerations()
                expect(generations.map((row) => row.generation)).toEqual([2, 3, 4, 5, 6])
                expect(generations[0]?.retiredAt).toEqual(now)

                await collectAppRuntimeHistory(
                    transaction,
                    new Date(now.getTime() + APP_MESSAGE_RETENTION_MS + 1),
                )
                expect((await remainingOperations()).map((row) => row.id).toSorted()).toEqual(
                    [accepted, running].toSorted(),
                )
                expect(
                    (await remainingReceipts()).map((row) => row.operationId).toSorted(),
                ).toEqual([accepted, running].toSorted())
                expect((await remainingGenerations()).map((row) => row.generation)).toEqual([
                    4, 5, 6,
                ])
                throw rollback
            }),
        ).rejects.toBe(rollback)
    },
)
