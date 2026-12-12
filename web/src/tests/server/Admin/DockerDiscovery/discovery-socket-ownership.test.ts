import { expect, test } from 'bun:test'
import type { DockerDiscoverySnapshot } from '@/lib/DockerDiscovery/Types/docker-discovery.types.ts'
import type { DiscoveryRegistry } from '@/lib/DockerDiscovery/Types/management.types.ts'
import {
    createDiscoveryPlan,
    discoveryEndpointHash,
    discoveryHash,
    discoverySourceKey,
} from '@/server/Admin/DockerDiscovery/discovery-plan.ts'
import type { DiscoveryInventory } from '@/server/Admin/DockerDiscovery/Types/discovery-plan.types.ts'
import {
    DISCOVERY_ACTOR,
    DISCOVERY_HOST,
    discoveredHost,
    discoveryCandidate,
    discoveryRegistry,
    discoverySnapshot,
} from '@/tests/Helpers/discoveryFixture.ts'

const firstSocket = 'unix:///var/run/docker.sock'
const secondSocket = 'unix:///run/rootless/docker.sock'
const sourceId = 'compose:example/app'
const legacyEndpointHash = discoveryHash('null')
const legacyKey = discoveryHash([legacyEndpointHash, sourceId])
const connectorRevision = 1
const replacementId = 'b'.repeat(64)
const existingHost = discoveredHost()
const existingInventory: DiscoveryInventory = {
    hosts: [existingHost],
    domains: [{ domain: 'app.example.com', proxyHostId: DISCOVERY_HOST }],
}
const changedCandidate = discoveryCandidate({ domains: ['changed.example.com'] })

function socketSnapshot(
    endpoint = firstSocket,
    candidates = [changedCandidate],
    overrides: Partial<DockerDiscoverySnapshot> = {},
) {
    return discoverySnapshot(candidates, {
        configuration: {
            version: 1,
            revision: connectorRevision,
            settings: { enabled: true, endpoint },
        },
        ...overrides,
    })
}

function socketRegistry(
    ownerKey = legacyKey,
    overrides: Partial<DiscoveryRegistry> = {},
): DiscoveryRegistry {
    return discoveryRegistry({
        enabled: true,
        actorUserId: DISCOVERY_ACTOR,
        connectorRevision,
        endpointHash: legacyEndpointHash,
        owners: [
            {
                key: ownerKey,
                sourceId,
                hostId: DISCOVERY_HOST,
                containerId: discoveryCandidate().containerId,
                domains: existingHost.domains,
                state: 'managed',
                error: null,
            },
        ],
        ...overrides,
    })
}

test('keys Unix sockets by their exact path, including spaces and Unicode', () => {
    const unicodeSocket = 'unix:///var/run/démo lab/docker.sock'
    expect(discoveryEndpointHash(firstSocket)).toBe(discoveryHash(firstSocket))
    expect(discoveryEndpointHash(secondSocket)).toBe(discoveryHash(secondSocket))
    expect(discoveryEndpointHash(unicodeSocket)).toBe(discoveryHash(unicodeSocket))
    expect(discoveryEndpointHash(unicodeSocket)).not.toBe(
        discoveryHash('unix:///var/run/d%C3%A9mo%20lab/docker.sock'),
    )
    expect(discoverySourceKey(firstSocket, sourceId)).not.toBe(
        discoverySourceKey(secondSocket, sourceId),
    )
    expect(discoverySourceKey(firstSocket, sourceId)).not.toBe(legacyKey)
})

test.each([
    ['http://DOCKER.local:80/', 'http://docker.local'],
    ['https://DOCKER.local:443/', 'https://docker.local'],
] as const)('keeps normalized HTTP(S) ownership for %s', (endpoint, origin) => {
    expect(discoveryEndpointHash(endpoint)).toBe(discoveryHash(origin))
    expect(discoverySourceKey(endpoint, sourceId)).toBe(
        discoveryHash([discoveryHash(origin), sourceId]),
    )
})

test('another daemon reporting the same source cannot update the first socket host', () => {
    const ownerKey = discoverySourceKey(firstSocket, sourceId)
    const registry = socketRegistry(ownerKey, { endpointHash: discoveryEndpointHash(secondSocket) })
    const plan = createDiscoveryPlan(socketSnapshot(secondSocket), registry, existingInventory)

    expect(plan.changes).toHaveLength(1)
    expect(plan.changes[0]).toMatchObject({
        key: discoverySourceKey(secondSocket, sourceId),
        host: null,
    })
    expect(plan.rows.find((row) => row.key === ownerKey)).toMatchObject({
        hostId: DISCOVERY_HOST,
        state: 'unavailable',
    })
})

test('a replacement container on the same socket updates the existing host', () => {
    const ownerKey = discoverySourceKey(firstSocket, sourceId)
    const registry = socketRegistry(ownerKey, { endpointHash: discoveryEndpointHash(firstSocket) })
    const replacement = { ...changedCandidate, containerId: replacementId }
    const plan = createDiscoveryPlan(
        socketSnapshot(firstSocket, [replacement]),
        registry,
        existingInventory,
    )

    expect(plan.changes).toHaveLength(1)
    expect(plan.changes[0]).toMatchObject({
        key: ownerKey,
        host: { id: DISCOVERY_HOST },
        candidate: { containerId: replacementId },
        input: { domains: changedCandidate.domains },
    })
})

test.each([firstSocket, secondSocket])(
    'legacy ownership blocks implicit binding on %s after domains and container ID change',
    (endpoint) => {
        const replacement = { ...changedCandidate, containerId: replacementId }
        const plan = createDiscoveryPlan(
            socketSnapshot(endpoint, [replacement]),
            socketRegistry(),
            existingInventory,
        )

        expect(plan.changes).toEqual([])
        expect(plan.rows.find((row) => row.containerId === replacementId)).toMatchObject({
            key: legacyKey,
            state: 'conflicted',
            issues: expect.arrayContaining(['socket_review_required']),
        })
    },
)

test('a legacy detached source suppresses recreation after switching sockets', () => {
    const registry = socketRegistry()
    registry.owners[0]!.state = 'detached'
    const replacement = { ...changedCandidate, containerId: replacementId }
    const plan = createDiscoveryPlan(socketSnapshot(secondSocket, [replacement]), registry, {
        hosts: [],
        domains: [],
    })

    expect(plan.changes).toEqual([])
    expect(plan.rows.find((row) => row.containerId === replacementId)).toMatchObject({
        key: legacyKey,
        state: 'detached',
    })
    expect(plan.rows.every((row) => row.socketBinding === undefined)).toBe(true)
})

test.each([
    ['legacy hash with reconciliation enabled', legacyEndpointHash, true],
    ['current hash with reconciliation paused', discoveryHash(firstSocket), false],
] as const)(
    'offers a review with the existing host domains for %s',
    (_reason, endpointHash, enabled) => {
        const plan = createDiscoveryPlan(
            socketSnapshot(),
            socketRegistry(legacyKey, { endpointHash, enabled }),
            existingInventory,
        )

        expect(plan.changes).toEqual([])
        expect(plan.rows).toHaveLength(1)
        expect(plan.rows[0]).toMatchObject({
            key: legacyKey,
            hostId: DISCOVERY_HOST,
            state: 'conflicted',
            issues: expect.arrayContaining(['socket_review_required']),
            socketBinding: { domains: existingHost.domains },
        })
    },
)

const otherHost = discoveredHost({
    id: '0198d98a-0000-7000-8000-000000000003',
    domains: changedCandidate.domains,
})

const ineligibleInventories: [string, DiscoveryInventory][] = [
    ['missing host', { ...existingInventory, hosts: [] }],
    ['duplicate host', { ...existingInventory, hosts: [existingHost, existingHost] }],
    ['app-owned host', { ...existingInventory, hosts: [{ ...existingHost, appManaged: true }] }],
    [
        'host domains changed since the legacy binding',
        {
            hosts: [discoveredHost({ domains: ['edited.example.com'] })],
            domains: [{ domain: 'edited.example.com', proxyHostId: DISCOVERY_HOST }],
        },
    ],
    [
        'rejected candidate reference',
        {
            ...existingInventory,
            rejections: { [changedCandidate.containerId]: 'reference_invalid' },
        },
    ],
    [
        'occupied candidate domain',
        {
            hosts: [existingHost, otherHost],
            domains: [
                ...existingInventory.domains,
                { domain: 'changed.example.com', proxyHostId: otherHost.id },
            ],
        },
    ],
]

test.each(ineligibleInventories)('withholds socket binding with %s', (_reason, inventory) => {
    const plan = createDiscoveryPlan(socketSnapshot(), socketRegistry(), inventory)
    expect(plan.changes).toEqual([])
    expect(plan.rows.every((row) => row.socketBinding === undefined)).toBe(true)
})

const ambiguousRegistry = socketRegistry()
ambiguousRegistry.owners.push({
    ...ambiguousRegistry.owners[0]!,
    key: discoveryHash([legacyEndpointHash, 'name:other']),
    sourceId: 'name:other',
})
const ineligibleRegistries: [string, DiscoveryRegistry][] = [
    ['unknown connector revision', socketRegistry(legacyKey, { connectorRevision: null })],
    ['outdated connector revision', socketRegistry(legacyKey, { connectorRevision: 0 })],
    [
        'another endpoint hash',
        socketRegistry(legacyKey, { endpointHash: discoveryHash(secondSocket) }),
    ],
    ['another active source binding to the same host', ambiguousRegistry],
]

test.each(ineligibleRegistries)('withholds socket binding with %s', (_reason, registry) => {
    const plan = createDiscoveryPlan(socketSnapshot(), registry, existingInventory)
    expect(plan.changes).toEqual([])
    expect(plan.rows.every((row) => row.socketBinding === undefined)).toBe(true)
})

const ineligibleSnapshots: [string, DockerDiscoverySnapshot][] = [
    [
        'duplicate source',
        socketSnapshot(firstSocket, [
            changedCandidate,
            {
                ...changedCandidate,
                containerId: replacementId,
                domains: ['other.example.com'],
            },
        ]),
    ],
    [
        'disabled',
        socketSnapshot(firstSocket, [changedCandidate], {
            configuration: {
                version: 1,
                revision: connectorRevision,
                settings: { enabled: false, endpoint: firstSocket },
            },
            status: 'disabled',
        }),
    ],
    ['stale', socketSnapshot(firstSocket, [changedCandidate], { stale: true })],
    ['error', socketSnapshot(firstSocket, [changedCandidate], { error: 'invalid_response' })],
]

test.each(ineligibleSnapshots)(
    'withholds socket binding from a %s snapshot',
    (_reason, snapshot) => {
        const plan = createDiscoveryPlan(snapshot, socketRegistry(), existingInventory)
        expect(plan.changes).toEqual([])
        expect(plan.rows.every((row) => row.socketBinding === undefined)).toBe(true)
    },
)
