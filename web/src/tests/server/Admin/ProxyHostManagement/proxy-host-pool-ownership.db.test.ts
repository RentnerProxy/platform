import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

import { hostDomains, proxyHosts } from '@/db/schema.ts'
import { readCertificateJobHost } from '@/server/Admin/ProxyHostManagement/certificate-jobs.storage.server.ts'
import {
    claimProxyHostPool,
    hasProxyHostPoolDependencies,
    readProxyHostPoolStates,
    readProxyHostPoolControl,
    readProxyHostPoolOwner,
    releaseProxyHostPool,
} from '@/server/Admin/ProxyHostManagement/proxy-host-pool-ownership.server.ts'
import {
    deleteProxyHostInTransaction,
    updateProxyHostInTransaction,
} from '@/server/Admin/ProxyHostManagement/proxy-hosts.mutations.server.ts'
import {
    activateAppRuntimeGenerationInTransaction,
    checkAppRuntimeDependenciesInTransaction,
    registerAppRuntimeGenerationInTransaction,
    revokeAppRuntimeGenerationInTransaction,
} from '@/server/AppRuntime/lifecycle.server.ts'
import { readProxyRuntimeSnapshot } from '@/server/ProxyRuntime/proxy-runtime-data.ts'

const integrationEnabled =
    process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' && Boolean(process.env.DATABASE_URL)
const integrationTest = integrationEnabled ? test : test.skip

integrationTest(
    'adopts one existing pool, fences topology edits, and returns it without changing runtime',
    async () => {
        const { db } = await import('@/db/index.ts')
        const rollback = new Error('rollback the pool ownership fixture')
        await expect(
            db.transaction(async (transaction) => {
                const register = async (appId: string, uid: number, active = true) => {
                    const identity = {
                        appId,
                        uid,
                        installationId: crypto.randomUUID(),
                        generation: 1,
                    }
                    const lease = new Date(Date.now() + 60_000)
                    await registerAppRuntimeGenerationInTransaction(transaction, {
                        identity,
                        leaseExpiresAt: lease,
                        capabilities: [],
                    })
                    if (active)
                        await activateAppRuntimeGenerationInTransaction(
                            transaction,
                            identity,
                            lease,
                        )
                    return identity
                }
                const owner = await register('rentnerproxy.load-balancer', 40_912)
                const other = await register('rentnerproxy.load-balancer', 40_913)
                const preparing = await register('rentnerproxy.load-balancer', 40_914, false)
                const unrelatedApp = await register('rentnerproxy.test-unrelated', 40_915)

                const hostId = Bun.randomUUIDv7()
                const manualId = Bun.randomUUIDv7()
                const withoutPoolId = Bun.randomUUIDv7()
                const domain = `pool-${hostId}.test`
                const pool = {
                    policy: 'first' as const,
                    members: [
                        { host: 'pool-primary.internal', port: 8080 },
                        { host: 'pool-standby.internal', port: 8080 },
                    ],
                }
                await transaction.insert(proxyHosts).values([
                    {
                        id: hostId,
                        // A clock correction cannot make an earlier form become current again.
                        updatedAt: new Date('2100-01-01T00:00:00.000Z'),
                        forwardScheme: 'http',
                        forwardHost: pool.members[0]!.host,
                        forwardPort: 8080,
                        enabled: true,
                        upstreamPool: sql`${JSON.stringify(pool)}::text::jsonb`,
                    },
                    {
                        id: manualId,
                        forwardScheme: 'http',
                        forwardHost: pool.members[0]!.host,
                        forwardPort: 8080,
                        enabled: false,
                        upstreamPool: sql`${JSON.stringify(pool)}::text::jsonb`,
                    },
                    {
                        id: withoutPoolId,
                        forwardScheme: 'http',
                        forwardHost: 'single.internal',
                        forwardPort: 8080,
                        enabled: false,
                    },
                ])
                await transaction.insert(hostDomains).values([
                    { proxyHostId: hostId, domain },
                    { proxyHostId: manualId, domain: `pool-${manualId}.test` },
                    { proxyHostId: withoutPoolId, domain: `pool-${withoutPoolId}.test` },
                ])

                await expect(
                    claimProxyHostPool(transaction, hostId, unrelatedApp.installationId),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })
                await expect(
                    claimProxyHostPool(transaction, hostId, preparing.installationId),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })
                await expect(
                    claimProxyHostPool(transaction, withoutPoolId, owner.installationId),
                ).rejects.toMatchObject({ code: 'invalid_input' })

                const initialJob = await readCertificateJobHost(transaction, hostId)
                const initialRevision = (await readProxyRuntimeSnapshot(transaction)).revision
                await claimProxyHostPool(transaction, hostId, owner.installationId)
                await claimProxyHostPool(transaction, hostId, owner.installationId)
                const firstClaim = await readProxyHostPoolControl(transaction, hostId)
                expect(firstClaim?.installationId).toBe(owner.installationId)
                await releaseProxyHostPool(transaction, hostId, owner.installationId)
                await claimProxyHostPool(transaction, hostId, owner.installationId)
                const secondClaim = await readProxyHostPoolControl(transaction, hostId)
                if (!secondClaim) throw new Error('Expected the new claim')
                expect(secondClaim.id).not.toBe(firstClaim?.id)
                expect((await readCertificateJobHost(transaction, hostId)).revision).toBe(
                    initialJob.revision,
                )
                expect((await readProxyRuntimeSnapshot(transaction)).revision).toBe(initialRevision)
                expect(await readProxyHostPoolOwner(transaction, hostId)).toBe(owner.installationId)
                expect(await hasProxyHostPoolDependencies(transaction, owner.installationId)).toBe(
                    true,
                )
                expect(await hasProxyHostPoolDependencies(transaction, other.installationId)).toBe(
                    false,
                )

                expect(
                    await readProxyHostPoolStates(transaction, [hostId, manualId, withoutPoolId]),
                ).toEqual(new Map([[hostId, { poolRevision: secondClaim.id, poolManaged: true }]]))
                await expect(
                    claimProxyHostPool(transaction, hostId, other.installationId),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })

                const actor = {
                    userId: null,
                    operationId: crypto.randomUUID(),
                    authorize() {},
                }
                const unchanged = {
                    proxyHostId: hostId,
                    domains: [domain],
                    enabled: true,
                    forwardScheme: 'http' as const,
                    forwardHost: pool.members[0]!.host,
                    forwardPort: 8080,
                }
                const changedPool = {
                    ...pool,
                    members: [pool.members[0]!, { host: 'replacement.internal', port: 8081 }],
                }
                const changed = { ...unchanged, upstreamPool: changedPool }
                const forged = { ...changed, poolInstallationId: owner.installationId }
                await expect(
                    updateProxyHostInTransaction(transaction, actor, forged),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })
                await expect(
                    updateProxyHostInTransaction(transaction, actor, changed),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })
                await expect(
                    updateProxyHostInTransaction(
                        transaction,
                        actor,
                        changed,
                        undefined,
                        other.installationId,
                    ),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })
                await expect(
                    updateProxyHostInTransaction(transaction, actor, {
                        ...unchanged,
                        forwardPort: 8081,
                    }),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })
                await expect(
                    deleteProxyHostInTransaction(transaction, actor, hostId),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })

                const disabled = await updateProxyHostInTransaction(transaction, actor, {
                    ...unchanged,
                    enabled: false,
                })
                expect(disabled.enabled).toBe(false)
                expect(disabled.updatedAt.getTime()).toBeGreaterThan(
                    initialJob.host.updatedAt.getTime(),
                )
                expect(disabled.upstreamPool).toEqual(pool)
                const edited = await updateProxyHostInTransaction(
                    transaction,
                    actor,
                    changed,
                    undefined,
                    owner.installationId,
                )
                expect(edited.upstreamPool).toEqual(changedPool)
                expect(edited.updatedAt.getTime()).toBeGreaterThan(disabled.updatedAt.getTime())
                expect((await readProxyRuntimeSnapshot(transaction)).revision).not.toBe(
                    initialRevision,
                )

                await revokeAppRuntimeGenerationInTransaction(transaction, owner)
                await checkAppRuntimeDependenciesInTransaction(
                    transaction,
                    owner,
                    'workers-stopped',
                )
                await expect(
                    checkAppRuntimeDependenciesInTransaction(transaction, owner, 'removable'),
                ).rejects.toMatchObject({ code: 'conflict' })
                await expect(
                    checkAppRuntimeDependenciesInTransaction(transaction, owner, 'purge-data'),
                ).rejects.toMatchObject({ code: 'conflict' })
                expect(
                    await checkAppRuntimeDependenciesInTransaction(transaction, other, 'removable'),
                ).toEqual({ openHandoffs: [], providerDependencies: [] })
                await expect(
                    releaseProxyHostPool(transaction, hostId, other.installationId),
                ).rejects.toMatchObject({ code: 'pool_app_managed' })

                const editedJob = await readCertificateJobHost(transaction, hostId)
                expect(editedJob.revision).not.toBe(initialJob.revision)
                const editedRevision = (await readProxyRuntimeSnapshot(transaction)).revision
                await releaseProxyHostPool(transaction, hostId, owner.installationId)
                expect(await readProxyHostPoolOwner(transaction, hostId)).toBeNull()
                const released = await readCertificateJobHost(transaction, hostId)
                expect(released.revision).toBe(editedJob.revision)
                expect(released.host.updatedAt).toEqual(edited.updatedAt)
                const returned = await readProxyHostPoolControl(transaction, hostId)
                if (!returned) throw new Error('Expected the return revision')
                expect(returned.id).toBeString()
                expect(returned.id).not.toBe(secondClaim.id)
                expect(await readProxyHostPoolStates(transaction, [hostId])).toEqual(
                    new Map([[hostId, { poolRevision: returned.id }]]),
                )
                await expect(
                    updateProxyHostInTransaction(transaction, actor, {
                        ...unchanged,
                        upstreamPool: pool,
                        expectedUpdatedAt: edited.updatedAt.toISOString(),
                        expectedPoolRevision: secondClaim.id,
                    }),
                ).rejects.toMatchObject({ code: 'configuration_conflict' })
                expect((await readProxyRuntimeSnapshot(transaction)).revision).toBe(editedRevision)
                expect(
                    await checkAppRuntimeDependenciesInTransaction(transaction, owner, 'removable'),
                ).toEqual({ openHandoffs: [], providerDependencies: [] })
                expect(
                    (
                        await updateProxyHostInTransaction(transaction, actor, {
                            ...unchanged,
                            upstreamPool: pool,
                            expectedUpdatedAt: released.host.updatedAt.toISOString(),
                            expectedPoolRevision: returned.id,
                        })
                    ).upstreamPool,
                ).toEqual(pool)
                await deleteProxyHostInTransaction(transaction, actor, hostId)
                expect(await readProxyHostPoolControl(transaction, hostId)).toBeNull()
                throw rollback
            }),
        ).rejects.toBe(rollback)
    },
)
