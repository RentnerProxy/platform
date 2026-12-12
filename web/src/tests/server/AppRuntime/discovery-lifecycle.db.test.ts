import { expect, test } from 'bun:test'
import { asc, eq } from 'drizzle-orm'

import {
    APP_DOCKER_CONNECTION_ID,
    APP_DOCKER_INVENTORY_CAPABILITY,
} from '@/config/docker-discovery.config.ts'
import { appRuntimeGenerations, legacyFeatureHandoffs } from '@/db/schema.ts'
import { APP_RUNTIME_SUPPORT_CAPABILITIES } from '@/server/AppRuntime/authority-policy.server.ts'
import { readAppRuntimeLiveServiceInTransaction } from '@/server/AppRuntime/authority.server.ts'
import {
    abortAppRuntimeHandoffsInTransaction,
    activateAppRuntimeGenerationInTransaction,
    checkAppRuntimeDependenciesInTransaction,
    registerAppRuntimeGenerationInTransaction,
    replaceAppRuntimeGrantsInTransaction,
    revokeAppRuntimeGenerationInTransaction,
} from '@/server/AppRuntime/lifecycle.server.ts'
import { lockLegacyFeatureDomain } from '@/server/LegacyHandoff/ownership.server.ts'

const integrationEnabled =
    process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' && Boolean(process.env.DATABASE_URL)
const integrationTest = integrationEnabled ? test : test.skip

const profile = 'docker-discovery'
const providerGrant = {
    capability: APP_RUNTIME_SUPPORT_CAPABILITIES.provider,
    resourceId: profile,
    allowService: true,
}
const inventoryGrant = {
    capability: APP_DOCKER_INVENTORY_CAPABILITY,
    resourceId: APP_DOCKER_CONNECTION_ID,
    allowService: true,
}

integrationTest.each(['exported', 'committed'] as const)(
    'Discovery handoff requires a compatible active generation when %s',
    async (state) => {
        const { db } = await import('@/db/index.ts')
        const rollback = new Error('rollback Discovery lifecycle fixture')
        await expect(
            db.transaction(async (transaction) => {
                const installationId = crypto.randomUUID()
                const identity = {
                    installationId,
                    appId: 'rentnerproxy.docker-discovery',
                    uid: 40_482,
                    generation: 1,
                }
                const lease = new Date(Date.now() + 60_000)
                const prepare = async (
                    generation: number,
                    grants: Parameters<typeof replaceAppRuntimeGrantsInTransaction>[2],
                    declaresDiscovery = true,
                ) => {
                    const candidate = { ...identity, generation }
                    await registerAppRuntimeGenerationInTransaction(transaction, {
                        identity: candidate,
                        leaseExpiresAt: lease,
                        capabilities: [APP_DOCKER_INVENTORY_CAPABILITY],
                        providerProfiles: declaresDiscovery ? [profile] : [],
                    })
                    await replaceAppRuntimeGrantsInTransaction(transaction, candidate, grants)
                    return candidate
                }
                const activate = (candidate: typeof identity) =>
                    transaction.transaction((savepoint) =>
                        activateAppRuntimeGenerationInTransaction(savepoint, candidate, lease),
                    )
                const activeGenerations = async () =>
                    (
                        await transaction
                            .select({
                                generation: appRuntimeGenerations.generation,
                                state: appRuntimeGenerations.state,
                            })
                            .from(appRuntimeGenerations)
                            .where(eq(appRuntimeGenerations.installationId, installationId))
                            .orderBy(asc(appRuntimeGenerations.generation))
                    ).filter(({ state: generationState }) => generationState === 'active')
                const dependencies = () =>
                    checkAppRuntimeDependenciesInTransaction(transaction, identity, 'removable')

                await activate(await prepare(1, [providerGrant, inventoryGrant]))
                await lockLegacyFeatureDomain(transaction, profile)
                await transaction.insert(legacyFeatureHandoffs).values({
                    domain: profile,
                    installationId,
                    state,
                    digest: 'a'.repeat(64),
                    partCount: 0,
                    committedAt: state === 'committed' ? new Date() : null,
                })

                const oldPackage = await prepare(2, [inventoryGrant], false)
                await expect(activate(oldPackage)).rejects.toMatchObject({ code: 'conflict' })
                const missingInventory = await prepare(3, [providerGrant])
                await expect(activate(missingInventory)).rejects.toMatchObject({ code: 'conflict' })
                const userOnlyProvider = await prepare(4, [
                    { ...providerGrant, allowService: false },
                    inventoryGrant,
                ])
                await expect(activate(userOnlyProvider)).rejects.toMatchObject({ code: 'conflict' })
                const userOnlyInventory = await prepare(5, [
                    providerGrant,
                    { ...inventoryGrant, allowService: false },
                ])
                await expect(activate(userOnlyInventory)).rejects.toMatchObject({
                    code: 'conflict',
                })
                expect(await activeGenerations()).toEqual([{ generation: 1, state: 'active' }])
                const previous = await readAppRuntimeLiveServiceInTransaction(
                    transaction,
                    installationId,
                )
                expect(previous?.principal.grants).toEqual(
                    expect.arrayContaining([providerGrant, inventoryGrant]),
                )

                // The manager can stop the old generation first, as on restart or rollback.
                await revokeAppRuntimeGenerationInTransaction(transaction, identity)
                const incompatibleRestart = await prepare(6, [inventoryGrant], false)
                await expect(activate(incompatibleRestart)).rejects.toMatchObject({
                    code: 'conflict',
                })
                expect(await activeGenerations()).toEqual([])
                const compatible = await prepare(7, [providerGrant, inventoryGrant])
                await activate(compatible)
                expect(await activeGenerations()).toEqual([{ generation: 7, state: 'active' }])
                expect(await dependencies()).toEqual({
                    openHandoffs: state === 'exported' ? [profile] : [],
                    providerDependencies: state === 'committed' ? [profile] : [],
                })

                // Stopped admin recovery can abort an open export. A committed domain still
                // belongs to the installation and still requires a compatible generation.
                await revokeAppRuntimeGenerationInTransaction(transaction, compatible)
                await abortAppRuntimeHandoffsInTransaction(transaction, compatible)
                expect(await dependencies()).toEqual({
                    openHandoffs: [],
                    providerDependencies: state === 'committed' ? [profile] : [],
                })
                const fallback = await prepare(8, [inventoryGrant], false)
                if (state === 'exported') {
                    await activate(fallback)
                    expect(await activeGenerations()).toEqual([{ generation: 8, state: 'active' }])
                } else {
                    await expect(activate(fallback)).rejects.toMatchObject({ code: 'conflict' })
                    expect(await activeGenerations()).toEqual([])
                }
                throw rollback
            }),
        ).rejects.toBe(rollback)
    },
)
