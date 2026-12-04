import type { ServerWebSocket } from 'bun'

import type { LiveSocketData } from './bun.types.ts'
import type { ProxyLiveRevisionSample } from './proxy-live-revision.types.ts'

import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'

export interface LiveConnectionData {
    readonly requestUrl: string
    readonly cookie: string | null
    readonly origin: string
    ws: ServerWebSocket<LiveSocketData> | null
    closed: boolean
    handshakeAbortController: AbortController | null
    subscriptions: Map<LiveTopic, LiveTopicSubscription>
    messageWindowStarted: number
    messageCount: number
}

export interface LiveTopicSubscription {
    readonly connection: LiveConnectionData
    readonly topic: LiveTopic
    readonly query: unknown
    readonly queryText: string
    timer: ReturnType<typeof setInterval> | null
    abortController: AbortController | null
    abortTimer: ReturnType<typeof setTimeout> | null
    inflight: boolean
    pending: ProxyLiveRevisionSample | true | null
    lastComparison: string | null
    active: boolean
}

export interface ProxyLiveSamplingGroup {
    readonly subscriptions: Set<LiveTopicSubscription>
    readonly timer: ReturnType<typeof setInterval>
    running: boolean
    pending: boolean
}

export interface SubscriptionManagerOptions {
    readonly readSnapshot: (
        subscription: LiveTopicSubscription,
        signal: AbortSignal,
        trackWork?: (work: Promise<unknown>) => void,
    ) => Promise<{
        readonly kind: 'success' | 'failure'
        readonly data?: unknown
        readonly status?: number
    }>
    readonly maxPayloadBytes: number
    readonly snapshotTimeoutMs: number
    readonly closeUnauthorized: (connection: LiveConnectionData) => void
    readonly closeUnavailable: (connection: LiveConnectionData, status: number) => void
    readonly closeBackpressured: (connection: LiveConnectionData) => void
}

export interface LiveSubscriptionManager {
    readonly drainResources: () => Promise<void>
    readonly acquireResource: (signal?: AbortSignal) => Promise<() => void>
    readonly resourceUsage: () => {
        readonly running: number
        readonly pending: number
        readonly oldestPendingAgeMs: number
        readonly admitted: number
        readonly busy: number
        readonly deadline: number
        readonly cancelled: number
    }
    readonly connections: Set<LiveConnectionData>
    readonly samplingGroupCount: number
    readonly sample: (subscription: LiveTopicSubscription) => Promise<void>
    readonly sampleChangedTopics: (topics?: readonly LiveTopic[]) => void
    readonly subscribe: (
        connection: LiveConnectionData,
        topic: LiveTopic,
        query: unknown,
        queryText: string,
    ) => boolean
    readonly unsubscribe: (connection: LiveConnectionData, topic: LiveTopic) => void
    readonly dispose: (connection: LiveConnectionData) => void
}
