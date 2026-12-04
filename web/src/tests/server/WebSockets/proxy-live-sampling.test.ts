import { AsyncLocalStorage } from 'node:async_hooks'
import { expect, jest, test } from 'bun:test'
import { LIVE_CHANGE_COALESCE_MS, LIVE_INTERVALS } from '@/config/realtime.config.ts'
import { BACKGROUND_RESOURCE_ENVELOPE } from '@/config/background-resources.config.ts'
import type { AuditEventInput } from '@/lib/Admin/AuditLogs/Types/audit-events.types.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'
import { receiveApplicationChange } from '@/server/WebSockets/applicationChanges.ts'
import {
    markAuditedApplicationMutation,
    withCommittedApplicationChanges,
} from '@/server/WebSockets/committedChanges.ts'
import { createProxyLiveRevisionReader } from '@/server/WebSockets/proxy-live-revision.ts'
import { isProxyLiveTopic } from '@/server/WebSockets/proxy-live-sampling.ts'
import { createLiveWebSocketRuntime } from '@/server/WebSockets/realtimeWebSocket.ts'
import type { LiveSocketData } from '@/server/WebSockets/Types/bun.types.ts'
import type { ProxyLiveTopic } from '@/server/WebSockets/Types/proxy-live-revision.types.ts'

const origin = 'https://proxy.example'
const scheduleImmediate = setImmediate
const settle = () => new Promise<void>((resolve) => scheduleImmediate(resolve))
const commit = (run: (transaction: object) => Promise<void>) => run({})

async function publishCommitted(event: AuditEventInput) {
    await withCommittedApplicationChanges(commit, async (transaction) => {
        markAuditedApplicationMutation(transaction, event)
    })
    jest.advanceTimersByTime(LIVE_CHANGE_COALESCE_MS)
    await settle()
}

async function openSocket(runtime: ReturnType<typeof createLiveWebSocketRuntime>, cookie: string) {
    let data: LiveSocketData | undefined
    const messages: string[] = []
    const closeCodes: number[] = []
    const result = await runtime.handle(
        new Request(new URL('/api/live', origin), {
            headers: { upgrade: 'websocket', origin, cookie },
        }),
        {
            upgrade(_request, options) {
                data = options?.data
                return true
            },
        } as Bun.Server<LiveSocketData>,
    )
    expect(result).toEqual({ handled: true })
    const socket = {
        data,
        sendText(message: string) {
            messages.push(message)
            return message.length
        },
        close(code: number) {
            closeCodes.push(code)
        },
    } as unknown as Bun.ServerWebSocket<LiveSocketData>
    await runtime.websocket.open?.(socket)
    return {
        socket,
        messages,
        closeCodes,
        subscribe: (topic: LiveTopic) =>
            runtime.websocket.message?.(
                socket,
                JSON.stringify({ type: 'subscribe', topic, query: {} }),
            ),
    }
}

test('shares proxy revision reads across authorized sockets and wakes only changed topics', async () => {
    jest.useFakeTimers()
    const requestContext = new AsyncLocalStorage<Request>()
    const sampleCounts: Record<ProxyLiveTopic, number> = {
        'proxy-hosts': 0,
        'redirect-hosts': 0,
        'access-policies': 0,
    }
    const authorizedCookies: Array<string | null | undefined> = []
    let proxyDigest = 'a'.repeat(64)
    let revokedCookie: string | undefined
    const forbidden = new Error('test permission revoked')
    const readRevision = createProxyLiveRevisionReader({
        async authorize() {
            const cookie = requestContext.getStore()?.headers.get('cookie')
            authorizedCookies.push(cookie)
            if (cookie === revokedCookie) throw forbidden
        },
        async readDigest(topic) {
            sampleCounts[topic] += 1
            return proxyDigest
        },
        async readRuntime() {
            return null
        },
    })
    const runtime = createLiveWebSocketRuntime({
        allowedOrigin: origin,
        readSnapshot: (request, { topic }) =>
            requestContext.run(request, async () => {
                if (!isProxyLiveTopic(topic)) return Response.json({ revision: 'session' })
                try {
                    return Response.json(await readRevision(topic))
                } catch (error) {
                    if (error === forbidden) return new Response(null, { status: 403 })
                    throw error
                }
            }),
    })

    try {
        const [first, second] = await Promise.all([
            openSocket(runtime, 'session=one'),
            openSocket(runtime, 'session=two'),
        ])
        await Promise.all([
            first.subscribe('proxy-hosts'),
            second.subscribe('proxy-hosts'),
            first.subscribe('access-policies'),
        ])
        await settle()
        expect(sampleCounts).toEqual({
            'proxy-hosts': 2,
            'redirect-hosts': 0,
            'access-policies': 1,
        })
        expect(runtime.samplingGroupCount).toBe(2)

        authorizedCookies.length = 0
        jest.advanceTimersByTime(LIVE_INTERVALS['proxy-hosts'])
        await settle()
        expect(sampleCounts['proxy-hosts']).toBe(3)
        expect(authorizedCookies.toSorted()).toEqual(['session=one', 'session=two'])

        proxyDigest = 'b'.repeat(64)
        await publishCommitted({
            actorKind: 'user',
            actorUserId: 'owner',
            resource: 'proxy-host',
            targetId: 'host-tag',
            action: 'update',
            result: 'success',
            metadata: { changedFields: ['tags'] },
        })
        expect(sampleCounts).toEqual({
            'proxy-hosts': 4,
            'redirect-hosts': 0,
            'access-policies': 1,
        })
        expect(first.messages.at(-1)).toEqual(second.messages.at(-1))
        expect(second.messages).toHaveLength(2)

        receiveApplicationChange({
            type: 'application.updated',
            payload: { version: 'remote-policy-change', topics: ['access-policies'] },
        })
        jest.advanceTimersByTime(LIVE_CHANGE_COALESCE_MS)
        await settle()
        expect(sampleCounts).toEqual({
            'proxy-hosts': 4,
            'redirect-hosts': 0,
            'access-policies': 2,
        })

        proxyDigest = 'c'.repeat(64)
        await second.subscribe('proxy-hosts')
        await settle()
        expect(sampleCounts['proxy-hosts']).toBe(5)
        expect(second.messages).toHaveLength(3)
        expect(first.messages.at(-1)).not.toEqual(second.messages.at(-1))

        revokedCookie = 'session=two'
        jest.advanceTimersByTime(LIVE_INTERVALS['proxy-hosts'] - 2 * LIVE_CHANGE_COALESCE_MS)
        await settle()
        expect(sampleCounts['proxy-hosts']).toBe(6)
        expect(second.closeCodes).toEqual([4001])
        expect(second.messages.at(-1)).toBe(JSON.stringify({ type: 'unauthorized' }))
        await runtime.websocket.close?.(first.socket, 1000, '')
        expect(runtime.samplingGroupCount).toBe(0)
        jest.advanceTimersByTime(LIVE_INTERVALS['proxy-hosts'])
        await settle()
        expect(sampleCounts['proxy-hosts']).toBe(6)

        const { running, pending } = BACKGROUND_RESOURCE_ENVELOPE.realtime
        const subscriberCount = running + pending + 1
        for (let index = 0; index < subscriberCount; index += 1) {
            // oxlint-disable-next-line no-await-in-loop -- Attach in sequence before testing the synchronized sampling tick.
            const subscriber = await openSocket(runtime, `session=fixture-${index}`)
            // oxlint-disable-next-line no-await-in-loop -- Setup only one fresh read at a time.
            await subscriber.subscribe('proxy-hosts')
            // oxlint-disable-next-line no-await-in-loop -- Let each fresh read finish before attaching the next socket.
            await settle()
        }
        authorizedCookies.length = 0
        const beforeSharedTick = sampleCounts['proxy-hosts']
        jest.advanceTimersByTime(LIVE_INTERVALS['proxy-hosts'])
        await settle()
        expect(sampleCounts['proxy-hosts']).toBe(beforeSharedTick + 1)
        expect(authorizedCookies).toHaveLength(subscriberCount)
        expect(new Set(authorizedCookies).size).toBe(subscriberCount)
    } finally {
        await runtime.shutdown()
        globalThis.rentnerproxyRealtimeEvents = undefined
        jest.useRealTimers()
    }
})

test.each([
    ['role', 'update', { changedFields: ['permissions'] }],
    ['user', 'update', { changedFields: ['roles'] }],
    ['user', 'update', { changedFields: ['email'] }],
    ['user', 'disable', undefined],
    ['session', 'logout', undefined],
    ['security-settings', 'update', { changedFields: ['oidcProviders'] }],
    ['password', 'reset', undefined],
    ['totp', 'disable', undefined],
    ['recovery-codes', 'rotate', undefined],
    ['passkey', 'create', undefined],
] as const)(
    'reauthorizes a data-only subscription on %s %s',
    async (resource, action, metadata) => {
        jest.useFakeTimers()
        let revoked = false
        let hostReads = 0
        const runtime = createLiveWebSocketRuntime({
            allowedOrigin: origin,
            readSnapshot: (_request, { topic }) => {
                if (topic === 'access-policies') {
                    hostReads += 1
                    if (revoked) return new Response(null, { status: 403 })
                }
                return Response.json({ revision: 'current' })
            },
        })
        const audit = {
            actorKind: 'user',
            actorUserId: 'owner',
            targetId: 'fixture',
            result: 'success',
        } as const
        try {
            const client = await openSocket(runtime, 'session=fixture')
            await client.subscribe('access-policies')
            await settle()
            expect(hostReads).toBe(1)
            revoked = true
            await publishCommitted({
                ...audit,
                resource: 'role',
                action: 'update',
                metadata: { changedFields: ['name'] },
            })
            expect(hostReads).toBe(1)
            expect(client.closeCodes).toEqual([])

            await publishCommitted({
                ...audit,
                resource,
                action,
                ...(metadata ? { metadata } : {}),
            })
            expect(hostReads).toBe(2)
            expect(client.closeCodes).toEqual([4001])
            expect(client.messages.at(-1)).toBe(JSON.stringify({ type: 'unauthorized' }))
        } finally {
            await runtime.shutdown()
            globalThis.rentnerproxyRealtimeEvents = undefined
            jest.useRealTimers()
        }
    },
)

test('refreshes the certificate snapshot after a host certificate assignment commits', async () => {
    jest.useFakeTimers()
    let assignedHostCount = 0
    let certificateReads = 0
    const runtime = createLiveWebSocketRuntime({
        allowedOrigin: origin,
        readSnapshot: (_request, { topic }) => {
            if (topic !== 'certificates') return Response.json({ revision: 'session' })
            certificateReads++
            return Response.json({ revision: String(assignedHostCount) })
        },
    })
    const audit = {
        actorKind: 'user',
        actorUserId: 'owner',
        targetId: 'redirect-host',
        resource: 'redirect-host',
        action: 'update',
        result: 'success',
    } as const
    try {
        const client = await openSocket(runtime, 'session=fixture')
        await client.subscribe('certificates')
        await settle()
        expect(certificateReads).toBe(1)
        await publishCommitted({ ...audit, metadata: { changedFields: ['domains'] } })
        expect(certificateReads).toBe(1)

        assignedHostCount = 1
        await publishCommitted({
            ...audit,
            metadata: { changedFields: ['domains', 'certificate'] },
        })
        expect(certificateReads).toBe(2)
        expect(JSON.parse(client.messages.at(-1) ?? 'null')).toMatchObject({
            topic: 'certificates',
            payload: { revision: '1' },
        })
    } finally {
        await runtime.shutdown()
        globalThis.rentnerproxyRealtimeEvents = undefined
        jest.useRealTimers()
    }
})
