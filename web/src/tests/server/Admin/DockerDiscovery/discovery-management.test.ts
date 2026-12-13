import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { DISCOVERY_ACTOR, DISCOVERY_HOST } from '@/tests/Helpers/discoveryFixture.ts'

test('management protects activation previews, actors, revisions, detachment and uncertain cross-component writes', async () => {
    const script = `
        import assert from 'node:assert/strict'
        import { mock } from 'bun:test'
        import { PERMISSIONS } from './config/permissions.config.ts'
        import { AppRuntimeAuthorityError } from './server/AppRuntime/Types/authority.types.ts'
        import { AuthDomainError } from './server/Auth/Core/errors.server.ts'
        import { discoveryRegistry, discoverySnapshot, discoveredHost } from './tests/Helpers/discoveryFixture.ts'
        const DISCOVERY_ACTOR = ${JSON.stringify(DISCOVERY_ACTOR)}
        const DISCOVERY_HOST = ${JSON.stringify(DISCOVERY_HOST)}
        let grants = new Set(Object.values(PERMISSIONS))
        let registry = discoveryRegistry()
        let snapshot = discoverySnapshot()
        let controllerReads = 0
        let writeFails = false
        let transactionDenied = false
        let rateLimited = false
        let discoveryOwner = { owner: 'platform' }
        let ownerAfterLock = null
        let liveGeneration = 2
        let serviceGrant = true
        const appPage = { installationId: 'official-discovery', generation: 2, route: 'overview' }
        const identity = { appId: 'rentnerproxy.docker-discovery', installationId: appPage.installationId, generation: 2, uid: 1001 }
        const locks = []
        const audits = []
        const writes = []
        async function permission(key, transactional = false) {
            if (!grants.has(key) || (transactional && transactionDenied)) throw new AuthDomainError('permission_denied', 'Denied')
            return { id: DISCOVERY_ACTOR, permissions: [...grants] }
        }
        mock.module('./server/Auth/Access/authorization.service.ts', () => ({ requirePermissionService: key => permission(key) }))
        mock.module('./server/Auth/Access/rbac.service.ts', () => ({ requirePermissionInTransaction: (_tx, _actor, key) => permission(key, true) }))
        mock.module('./server/Auth/Core/database.server.ts', () => ({ getAuthDatabase: () => ({ transaction: async operation => {
            const before = structuredClone(registry)
            try { return await operation({}) } catch (error) { registry = before; throw error }
        } }) }))
        mock.module('./server/ProxyRuntime/proxy-runtime-settings.ts', () => ({
            lockProxyRuntimeSettings: async () => { locks.push('runtime') },
        }))
        mock.module('./server/LegacyHandoff/ownership.server.ts', () => ({
            readLegacyFeatureOwnerInTransaction: async () => discoveryOwner,
            shareLegacyFeatureDomain: async () => {
                locks.push('domain')
                if (ownerAfterLock) discoveryOwner = ownerAfterLock
            },
            withSettledPlatformOwnedLegacyFeature: async (_tx, _domain, run) => {
                locks.push('legacy-writer')
                return discoveryOwner.owner === 'platform' ? { owned: true, value: await run() } : { owned: false }
            },
        }))
        mock.module('./server/AppRuntime/authority.server.ts', () => ({
            readAppRuntimeLiveServiceInTransaction: async () =>
                liveGeneration === null ? null : { principal: { identity: { ...identity, generation: liveGeneration } } },
        }))
        mock.module('./server/AppRuntime/discovery-authority.server.ts', () => ({
            requireDiscoveryService: async (_tx, credentials) => {
                locks.push('authority')
                assert.deepEqual(credentials.identity, identity)
                if (!serviceGrant) throw new AppRuntimeAuthorityError('forbidden')
                return { identity }
            },
        }))
        mock.module('./server/ProxyRuntime/proxy-runtime-data.ts', () => ({ readProxyRuntimeSnapshot: async () => assert.fail('management must not apply runtime state') }))
        mock.module('./server/Valkey/rate-limiter.service.ts', () => ({ consumeRateLimit: async () => {
            if (rateLimited) throw new Error('rate limited')
        } }))
        mock.module('./server/Audit/audit.service.ts', () => ({ appendAuditEventInTransactionService: async (_tx, value) => { audits.push(value) }, recordAuditEventBestEffortService: async value => { audits.push(value) } }))
        mock.module('./server/Admin/ProxyHostManagement/proxy-hosts.mutations.server.ts', () => ({
            createProxyHostInTransaction: async () => assert.fail('management must not bypass the reconciliation worker'),
            updateProxyHostInTransaction: async () => assert.fail('management must not bypass the reconciliation worker'),
        }))
        let inventory = { hosts: [], domains: [] }
        mock.module('./server/Admin/DockerDiscovery/discovery-inventory.server.ts', () => ({ readDiscoveryInventory: async () => structuredClone(inventory) }))
        mock.module('./server/Admin/DockerDiscovery/discovery-storage.server.ts', () => ({
            readDiscoveryRegistry: async () => structuredClone(registry),
            writeDiscoveryRegistry: async (_tx, value) => { if (writeFails) throw new Error('SYNTHETIC_PRIVATE_STORE_ERROR'); registry = structuredClone(value) },
            assertDiscoveryHostEditable: async () => {},
        }))
        mock.module('./server/Controller/docker-discovery.server.ts', () => ({ dockerDiscoveryController: {
            status: async () => { controllerReads++; return structuredClone(snapshot) },
            save: async input => {
                assert.equal(input.actorUserId, DISCOVERY_ACTOR)
                assert.equal(input.expectedRevision, snapshot.configuration.revision)
                writes.push(input)
                snapshot.configuration = { version: 1, revision: input.expectedRevision + 1, settings: input.configuration }
                return structuredClone(snapshot)
            },
            inspect: async input => { assert.equal(input.actorUserId, DISCOVERY_ACTOR); return { candidates: [] } },
        } }))
        const service = await import('./server/Admin/DockerDiscovery/discovery-management.service.ts')
        const { reconcileDiscoveryInTransaction } = await import('./server/Admin/DockerDiscovery/discovery-reconcile.server.ts')
        const { discoveryEndpointHash, discoveryHash, discoverySourceKey } = await import('./server/Admin/DockerDiscovery/discovery-plan.ts')
        grants.delete(PERMISSIONS.DOCKER_DISCOVERY_VIEW)
        await assert.rejects(service.getDiscoveryOverviewService(), /Denied/)
        assert.equal(controllerReads, 0)
        grants.add(PERMISSIONS.DOCKER_DISCOVERY_VIEW)
        const connection = { expectedRevision: 0, connectorRevision: snapshot.configuration.revision, endpoint: 'http://docker-proxy:2375', acknowledgeRestore: false }
        grants.delete(PERMISSIONS.DOCKER_DISCOVERY_MANAGE)
        await assert.rejects(service.connectDiscoveryService(connection), /Denied/)
        assert.equal(writes.length, 0)
        grants.add(PERMISSIONS.DOCKER_DISCOVERY_MANAGE)
        rateLimited = true
        await assert.rejects(service.connectDiscoveryService(connection), /rate limited/)
        assert.equal(writes.length, 0)
        rateLimited = false
        const retired = await service.getDiscoveryOverviewService()
        assert.equal(retired.management.canConfigure, false)
        assert.equal(retired.management.enabled, false)
        await assert.rejects(service.connectDiscoveryService(connection), /conflict/)
        await assert.rejects(service.inspectDiscoveryService({ endpoint: connection.endpoint }), /conflict/)
        await assert.rejects(service.changeDiscoveryService({ expectedRevision: 0, action: 'enable', previewToken: retired.previewToken }), /conflict/)
        assert.equal(registry.actorUserId, null)
        assert.equal(writes.length, 0)
        discoveryOwner = { owner: 'app', installationId: appPage.installationId }
        const overview = await service.getDiscoveryOverviewService(appPage)
        assert.deepEqual(overview.changes, { create: 1, update: 0 })
        assert.equal(overview.management.actorUserId, undefined)
        assert.equal(overview.management.endpointHash, undefined)
        await assert.rejects(service.changeDiscoveryService({ expectedRevision: 0, action: 'enable', previewToken: 'a'.repeat(64) }), /conflict/)
        grants.delete(PERMISSIONS.PROXY_HOSTS_APPLY)
        await assert.rejects(service.changeDiscoveryService({ expectedRevision: 0, action: 'enable', previewToken: overview.previewToken }, appPage), /permission/)
        grants.add(PERMISSIONS.PROXY_HOSTS_APPLY)
        const enabled = await service.changeDiscoveryService({ expectedRevision: 0, action: 'enable', previewToken: overview.previewToken }, appPage)
        assert.deepEqual(enabled, { revision: 1 })
        assert.equal(registry.actorUserId, DISCOVERY_ACTOR)
        transactionDenied = true
        await assert.rejects(service.changeDiscoveryService({ expectedRevision: 1, action: 'disable' }), /Denied/)
        assert.equal(registry.enabled, true)
        transactionDenied = false
        const owner = { key: 'a'.repeat(64), sourceId: 'name:app', hostId: DISCOVERY_HOST, containerId: 'a'.repeat(64), domains: ['app.example.com'], state: 'managed', error: null }
        registry.owners.push(owner)
        await service.changeDiscoveryService({ expectedRevision: 1, action: 'detach', key: owner.key })
        assert.equal(registry.owners[0].state, 'detached')
        assert.equal(registry.owners[0].hostId, DISCOVERY_HOST)
        await service.changeDiscoveryService({ expectedRevision: 2, action: 'disable' })
        assert.equal(registry.enabled, false)
        assert.equal(registry.owners.length, 1)
        await service.changeDiscoveryService({ expectedRevision: 3, action: 'disconnect' })
        assert.equal(snapshot.configuration.settings.enabled, false)
        assert.equal(registry.enabled, false)
        assert.equal(registry.actorUserId, null)
        assert.equal(registry.owners[0].hostId, DISCOVERY_HOST)
        assert.equal(registry.owners[0].state, 'detached')
        const forged = { endpoint: 'http://docker-proxy:2375', actorUserId: 'forged' }
        await assert.rejects(service.inspectDiscoveryService(forged), /invalid_input/)
        await service.inspectDiscoveryService({ endpoint: 'http://docker-proxy:2375' }, appPage)
        const old = structuredClone(registry)
        old.enabled = true; old.actorUserId = DISCOVERY_ACTOR; old.connectorRevision = snapshot.configuration.revision; old.endpointHash = discoveryEndpointHash(snapshot.configuration.settings.endpoint)
        registry = old
        writeFails = true
        await assert.rejects(service.connectDiscoveryService({ expectedRevision: registry.revision, connectorRevision: snapshot.configuration.revision, endpoint: 'http://other-engine:2375', acknowledgeRestore: false }, appPage), /SYNTHETIC_PRIVATE_STORE_ERROR/)
        assert.equal(registry.enabled, true)
        assert.notEqual(registry.connectorRevision, snapshot.configuration.revision)
        assert.equal(await reconcileDiscoveryInTransaction({}, registry, snapshot), false)
        writeFails = false
        const endpoint = 'unix:///run/discovery/example.sock'
        snapshot = discoverySnapshot()
        snapshot.configuration.settings.endpoint = endpoint
        const sourceId = snapshot.candidates[0].sourceId
        const key = discoveryHash([discoveryHash('null'), sourceId])
        const legacy = { ...owner, key, sourceId, containerId: 'b'.repeat(64), state: 'managed' }
        registry = discoveryRegistry({
            enabled: true, actorUserId: DISCOVERY_ACTOR,
            endpointHash: discoveryHash('null'), connectorRevision: snapshot.configuration.revision,
            owners: [legacy], results: [{key, error:'reconcile_failed'}],
        })
        inventory = { hosts: [discoveredHost()], domains: [{domain: legacy.domains[0], proxyHostId: DISCOVERY_HOST}] }
        const original = structuredClone(registry)
        assert.equal(await reconcileDiscoveryInTransaction({}, registry, snapshot), false)
        assert.deepEqual(registry, original)
        const review = await service.getDiscoveryOverviewService(appPage)
        assert.equal(review.management.enabled, false)
        assert.deepEqual(review.rows[0].socketBinding.domains, legacy.domains)
        const link = { expectedRevision: 0, action: 'bind_socket', key, previewToken: review.previewToken }
        await assert.rejects(service.changeDiscoveryService({ ...link, key: undefined }), /invalid_input/)
        await assert.rejects(service.changeDiscoveryService({ ...link, previewToken: undefined }), /invalid_input/)
        await assert.rejects(service.changeDiscoveryService({ ...link, key: 'c'.repeat(64) }, appPage), /conflict/)
        grants.delete(PERMISSIONS.PROXY_HOSTS_UPDATE)
        await assert.rejects(service.changeDiscoveryService(link, appPage), /permission/)
        grants.add(PERMISSIONS.PROXY_HOSTS_UPDATE)
        snapshot.configuration.settings.endpoint = 'unix:///run/discovery/other.sock'
        await assert.rejects(service.changeDiscoveryService(link, appPage), /conflict/)
        snapshot.configuration.settings.endpoint = endpoint
        snapshot.stale = true
        await assert.rejects(service.changeDiscoveryService(link, appPage), /endpoint_unavailable/)
        snapshot.stale = false
        inventory.hosts[0].appManaged = true
        const blocked = await service.getDiscoveryOverviewService(appPage)
        await assert.rejects(service.changeDiscoveryService({ ...link, previewToken: blocked.previewToken }, appPage), /conflict/)
        delete inventory.hosts[0].appManaged
        assert.deepEqual(registry, original)
        assert.deepEqual(await service.changeDiscoveryService(link, appPage), { revision: 1 })
        assert.equal(registry.enabled, false)
        assert.equal(registry.actorUserId, null)
        assert.equal(registry.endpointHash, discoveryEndpointHash(endpoint))
        assert.deepEqual(registry.results, [])
        assert.deepEqual(registry.owners, [{ ...legacy, key: discoverySourceKey(endpoint, sourceId), containerId: snapshot.candidates[0].containerId }])
        await assert.rejects(service.changeDiscoveryService(link, appPage), /conflict/)
        await assert.rejects(service.changeDiscoveryService({ ...link, expectedRevision: 1, action: 'enable' }), /conflict/)
        const linked = await service.getDiscoveryOverviewService(appPage)
        assert.equal(linked.rows[0].socketBinding, undefined)
        assert.equal(linked.rows[0].state, 'current')
        assert.deepEqual(await service.changeDiscoveryService({ expectedRevision: 1, action: 'enable', previewToken: linked.previewToken }, appPage), {revision: 2})
        assert.equal(registry.enabled, true)
        assert.equal(registry.actorUserId, DISCOVERY_ACTOR)
        const committed = { owner: 'app', installationId: appPage.installationId }
        const disable = { expectedRevision: 2, action: 'disable' }
        discoveryOwner = { ...committed, owner: 'handoff' }
        assert.equal((await service.getDiscoveryOverviewService(appPage)).management.ownership, 'handoff')
        assert.equal((await service.getDiscoveryOverviewService(appPage)).management.canConfigure, false)
        for (const action of ['disable', 'detach', 'disconnect', 'retry'])
            await assert.rejects(service.changeDiscoveryService({ ...disable, action, ...(action === 'detach' && { key: discoverySourceKey(endpoint, sourceId) }) }, appPage), /conflict/)
        await assert.rejects(service.inspectDiscoveryService({ endpoint }, appPage), /conflict/)

        discoveryOwner = committed
        const admin = await service.getDiscoveryOverviewService()
        assert.equal(admin.management.ownership, 'app')
        assert.equal(admin.management.canConfigure, false)
        assert.equal(admin.management.enabled, true)
        const retry = { expectedRevision: 2, action: 'retry' }
        const currentConnection = { ...connection, expectedRevision: 2, connectorRevision: snapshot.configuration.revision }
        for (const page of [undefined, {...appPage, generation: 1}, {...appPage, installationId: 'another-installation'}]) {
            await assert.rejects(service.changeDiscoveryService(retry, page), /conflict/)
            await assert.rejects(service.connectDiscoveryService(currentConnection, page), /conflict/)
            await assert.rejects(service.inspectDiscoveryService({ endpoint }, page), /conflict/)
        }
        serviceGrant = false
        assert.equal((await service.getDiscoveryOverviewService(appPage)).management.canConfigure, false)
        await assert.rejects(service.changeDiscoveryService(retry, appPage), /conflict/)
        serviceGrant = true
        assert.equal((await service.getDiscoveryOverviewService(appPage)).management.canConfigure, true)
        locks.length = 0
        ownerAfterLock = { ...committed, owner: 'handoff' }
        await assert.rejects(service.changeDiscoveryService(retry, appPage), /conflict/)
        assert.deepEqual(locks, ['authority', 'domain'])
        ownerAfterLock = null
        discoveryOwner = committed
        locks.length = 0
        await service.inspectDiscoveryService({ endpoint }, appPage)
        assert.deepEqual(locks, ['authority', 'domain', 'runtime'])

        liveGeneration = null
        const offline = (await service.getDiscoveryOverviewService(appPage)).management
        assert.equal(offline.canConfigure, false)
        assert.equal(offline.enabled, false)
        assert.equal(offline.synchronizationRequested, true)
        locks.length = 0
        assert.deepEqual(await service.changeDiscoveryService(disable), { revision: 3 })
        assert.equal(registry.actorUserId, null)
        assert.deepEqual(locks, ['domain', 'runtime'])
        const enable = { expectedRevision: 3, action: 'enable', previewToken: (await service.getDiscoveryOverviewService()).previewToken }
        await assert.rejects(service.changeDiscoveryService(enable, appPage), /conflict/)
        liveGeneration = 2
        grants.delete(PERMISSIONS.PROXY_HOSTS_APPLY)
        await assert.rejects(service.changeDiscoveryService(enable, appPage), /permission/)
        grants.add(PERMISSIONS.PROXY_HOSTS_APPLY)
        assert.deepEqual(await service.changeDiscoveryService(enable, appPage), { revision: 4 })
        assert.equal(registry.actorUserId, DISCOVERY_ACTOR)

        liveGeneration = null
        const detach = { expectedRevision: 4, action: 'detach', key: discoverySourceKey(endpoint, sourceId) }
        assert.deepEqual(await service.changeDiscoveryService(detach), { revision: 5 })
        assert.equal(registry.owners[0].state, 'detached')
        assert.deepEqual(await service.changeDiscoveryService({ expectedRevision: 5, action: 'disconnect' }), { revision: 6 })
        assert.equal(registry.enabled, false)
        assert.equal(registry.owners[0].hostId, DISCOVERY_HOST)
        assert.equal(audits.some(event => event.result === 'failure'), true)
        assert.equal(JSON.stringify(audits).includes('unix:'), false)
        assert.equal(JSON.stringify(audits).includes('http://'), false)
        assert.equal(JSON.stringify(audits).includes('PRIVATE'), false)
        console.log(JSON.stringify({ protected: true, uncertainWriteBlocked: true, writes: writes.length }))
    `
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
        env: {
            ...process.env,
            DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/rentnerproxy_unit',
        },
        stdout: 'pipe',
        stderr: 'pipe',
    })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual({
        protected: true,
        uncertainWriteBlocked: true,
        writes: 3,
    })
})
