import { describe, expect, test } from 'bun:test'
import type { DockerDiscoverySnapshot } from '@/lib/DockerDiscovery/Types/docker-discovery.types.ts'
import { readGrantedAppDockerInventory } from '@/server/AppRuntime/docker-inventory.server.ts'
import { AppRuntimeAuthorityError } from '@/server/AppRuntime/Types/authority.types.ts'

const signal = new AbortController().signal
const activeLease = () => Promise.resolve(new Date(Date.now() + 60_000))
const observedHost = {
    containerId: 'a'.repeat(64),
    sourceId: 'label:fixture',
    domains: ['fixture.example'],
    target: { scheme: 'https', address: '192.0.2.10', port: 443, network: 'test-proxy' },
    issues: [],
} as const
const snapshot = {
    configuration: {
        version: 1,
        revision: 3,
        settings: { enabled: true, endpoint: 'http://controller-fixture.example:2375' },
    },
    status: 'ready',
    stale: false,
    error: null,
    candidates: [
        {
            ...observedHost,
            domains: [...observedHost.domains],
            issues: [...observedHost.issues],
            certificateId: '0193c005-0000-7000-8000-000000000022',
            accessPolicyId: '0193c005-0000-7000-8000-000000000023',
            upstreamTlsServerName: 'backend.fixture.example',
        },
    ],
} satisfies DockerDiscoverySnapshot

describe('app Docker inventory projection', () => {
    test('checks authority around the read and returns only the bounded projection', async () => {
        const calls: string[] = []
        const result = await readGrantedAppDockerInventory(
            () => {
                calls.push('authorize')
                return activeLease()
            },
            signal,
            (receivedSignal) => {
                expect(receivedSignal).toBe(signal)
                calls.push('read')
                return Promise.resolve(snapshot)
            },
        )
        expect(calls).toEqual(['authorize', 'read', 'authorize'])
        expect(result).toEqual({
            connectionId: 'platform-docker',
            configurationRevision: 3,
            configured: true,
            enabled: true,
            status: 'ready',
            stale: false,
            error: null,
            candidates: [{ ...observedHost, domains: [...observedHost.domains], issues: [] }],
        })
    })

    test('denies access before consulting the controller', async () => {
        const denied = new AppRuntimeAuthorityError('forbidden')
        let attempted = false
        await expect(
            readGrantedAppDockerInventory(
                () => Promise.reject(denied),
                signal,
                () => {
                    attempted = true
                    return Promise.resolve(snapshot)
                },
            ),
        ).rejects.toBe(denied)
        expect(attempted).toBe(false)
    })

    test('withholds observations when the grant is revoked during the controller read', async () => {
        const denied = new AppRuntimeAuthorityError('forbidden')
        let revoked = false
        await expect(
            readGrantedAppDockerInventory(
                () => (revoked ? Promise.reject(denied) : activeLease()),
                signal,
                () => {
                    revoked = true
                    return Promise.resolve(snapshot)
                },
            ),
        ).rejects.toBe(denied)
    })

    test('withholds the snapshot if authority expires during the final check', async () => {
        let checked = false
        await expect(
            readGrantedAppDockerInventory(
                () => {
                    if (checked) return Promise.resolve(new Date(0))
                    checked = true
                    return activeLease()
                },
                signal,
                () => Promise.resolve(snapshot),
            ),
        ).rejects.toMatchObject({ code: 'unauthorized' })
    })

    test('returns a safe error when the controller is unavailable', async () => {
        await expect(
            readGrantedAppDockerInventory(activeLease, signal, () =>
                Promise.reject(new Error('private controller failure')),
            ),
        ).rejects.toThrow('The configured Docker inventory is unavailable.')
    })
})
