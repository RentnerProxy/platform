import type {
    LiveConnectionData,
    LiveTopicSubscription,
    ProxyLiveSamplingGroup,
    SubscriptionManagerOptions,
    LiveSubscriptionManager,
} from './Types/realtime-subscriptions.types.ts'

import { LIVE_INTERVALS, LIVE_MAX_SUBSCRIPTIONS } from '@/config/realtime.config.ts'
import { BACKGROUND_RESOURCE_ENVELOPE } from '@/config/background-resources.config.ts'
import {
    createResourceAdmission,
    ResourceAdmissionError,
    releaseAfterSettled,
} from '@/server/Foundation/resource-admission.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'
import { comparisonKey, snapshotMessage } from '@/lib/Live/snapshot.ts'
import { runDetachedTask } from '@/lib/Async/runDetachedTask.ts'
import { isProxyLiveTopic, withProxyLiveSample } from './proxy-live-sampling.ts'
import type { ProxyLiveRevisionSample, ProxyLiveTopic } from './Types/proxy-live-revision.types.ts'

/** Own globally bounded realtime permits across handshakes and snapshots, retaining capacity until tracked underlying reads actually settle. */
export function createSubscriptionManager(options: SubscriptionManagerOptions) {
    const admission = createResourceAdmission(BACKGROUND_RESOURCE_ENVELOPE.realtime)
    const outstanding = new Set<Promise<void>>()
    const connections = new Set<LiveConnectionData>()
    const proxyGroups = new Map<ProxyLiveTopic, ProxyLiveSamplingGroup>()
    let individualSamplers = 0
    let pressureLoggedAt = -Infinity

    function unsubscribe(connection: LiveConnectionData, topic: LiveTopic): void {
        const subscription = connection.subscriptions.get(topic)
        if (!subscription) return
        subscription.active = false
        subscription.pending = null
        subscription.abortController?.abort()
        subscription.abortController = null
        if (subscription.abortTimer !== null) clearTimeout(subscription.abortTimer)
        subscription.abortTimer = null
        if (subscription.timer !== null) {
            clearInterval(subscription.timer)
            subscription.timer = null
            individualSamplers -= 1
        }
        if (isProxyLiveTopic(topic)) {
            const group = proxyGroups.get(topic)
            group?.subscriptions.delete(subscription)
            if (group?.subscriptions.size === 0) {
                clearInterval(group.timer)
                proxyGroups.delete(topic)
            }
        }
        connection.subscriptions.delete(topic)
    }

    /** Track each admitted permit through idempotent release and emit rate-limited numeric pressure diagnostics without swallowing admission errors. */
    async function acquireResource(signal?: AbortSignal) {
        try {
            const release = await admission.acquire(signal)
            const completion = Promise.withResolvers<void>()
            outstanding.add(completion.promise)
            let released = false
            return () => {
                if (released) return
                released = true
                release()
                outstanding.delete(completion.promise)
                completion.resolve()
            }
        } catch (error) {
            if (
                error instanceof ResourceAdmissionError &&
                error.reason !== 'cancelled' &&
                Date.now() - pressureLoggedAt >=
                    BACKGROUND_RESOURCE_ENVELOPE.realtime.pressureLogIntervalMs
            ) {
                pressureLoggedAt = Date.now()
                console.warn('[realtime] Snapshot admission deferred', admission.snapshot())
            }
            throw error
        }
    }
    /** Coalesce per-subscription reads and defer overloaded admission to the periodic sampler; hold capacity past response timeout for tracked work. */
    async function sample(
        subscription: LiveTopicSubscription,
        revisionSample?: ProxyLiveRevisionSample,
    ): Promise<void> {
        const { connection } = subscription
        if (!subscription.active || connection.closed) return
        if (subscription.inflight) {
            subscription.pending = revisionSample ?? true
            return
        }
        subscription.inflight = true
        subscription.pending = null
        const controller = new AbortController()
        subscription.abortController = controller
        let release: (() => void) | undefined
        let deferred = false
        const actualWork = new Set<Promise<unknown>>()
        try {
            release = await acquireResource(controller.signal)
            if (!subscription.active || connection.closed) return
            subscription.abortTimer = setTimeout(
                () => controller.abort(),
                options.snapshotTimeoutMs,
            )
            const read = () =>
                options.readSnapshot(subscription, controller.signal, (work) =>
                    actualWork.add(work),
                )
            const result = await (revisionSample
                ? withProxyLiveSample(revisionSample, read)
                : read())
            if (!subscription.active || connection.closed) return
            if (result.kind === 'failure') {
                if (result.status === 401 || result.status === 403) {
                    options.closeUnauthorized(connection)
                } else {
                    options.closeUnavailable(connection, result.status ?? 503)
                }
                return
            }
            if (
                result.data &&
                typeof result.data === 'object' &&
                'maintenanceSuspended' in result.data &&
                result.data.maintenanceSuspended === true
            )
                return

            let comparison: string
            let message: string
            try {
                comparison = comparisonKey(result.data)
                message = snapshotMessage(
                    subscription.topic,
                    subscription.query,
                    result.data,
                    options.maxPayloadBytes,
                )
            } catch {
                options.closeUnavailable(connection, 413)
                return
            }
            if (comparison === subscription.lastComparison) return
            const ws = connection.ws
            if (!ws || ws.sendText(message) <= 0) {
                options.closeBackpressured(connection)
                return
            }
            subscription.lastComparison = comparison
        } catch (error) {
            if (!(error instanceof ResourceAdmissionError)) throw error
            // The existing periodic sampler retries; no additional callback/retry timer is queued.
            deferred = true
        } finally {
            releaseAfterSettled(release, actualWork)
            subscription.inflight = false
            if (subscription.abortTimer !== null) clearTimeout(subscription.abortTimer)
            subscription.abortTimer = null
            subscription.abortController = null
            if (!deferred && subscription.pending && subscription.active && !connection.closed) {
                const pending = subscription.pending
                subscription.pending = null
                queueMicrotask(() =>
                    requestSample(subscription, pending === true ? undefined : pending),
                )
            }
        }
    }

    async function sampleOrClose(
        subscription: LiveTopicSubscription,
        revisionSample?: ProxyLiveRevisionSample,
    ): Promise<void> {
        try {
            await sample(subscription, revisionSample)
        } catch {
            const { connection } = subscription
            if (subscription.active && !connection.closed) options.closeUnavailable(connection, 503)
        }
    }

    function requestSample(
        subscription: LiveTopicSubscription,
        revisionSample?: ProxyLiveRevisionSample,
    ): void {
        runDetachedTask(
            () => sampleOrClose(subscription, revisionSample),
            () => console.error('[realtime] Snapshot dispatch failed'),
        )
    }

    async function sampleProxyGroup(
        topic: ProxyLiveTopic,
        group: ProxyLiveSamplingGroup,
    ): Promise<void> {
        if (group.running) {
            group.pending = true
            return
        }
        group.running = true
        try {
            const width = BACKGROUND_RESOURCE_ENVELOPE.realtime.running
            do {
                group.pending = false
                const revisionSample = { topic }
                const subscriptions = [...group.subscriptions]
                for (let start = 0; start < subscriptions.length; start += width) {
                    // Bound per-topic fan-out so later subscriptions can reach shared admission.
                    // oxlint-disable-next-line no-await-in-loop -- Start the next batch only after the current batch finishes.
                    await Promise.all(
                        subscriptions
                            .slice(start, start + width)
                            .map((subscription) => sampleOrClose(subscription, revisionSample)),
                    )
                }
            } while (group.pending && group.subscriptions.size > 0)
        } finally {
            group.running = false
        }
    }

    function requestProxyGroup(topic: ProxyLiveTopic, group: ProxyLiveSamplingGroup): void {
        runDetachedTask(
            () => sampleProxyGroup(topic, group),
            () => console.error('[realtime] Proxy revision dispatch failed'),
        )
    }

    function subscribe(
        connection: LiveConnectionData,
        topic: LiveTopic,
        query: unknown,
        queryText: string,
    ): boolean {
        const existing = connection.subscriptions.get(topic)
        if (!existing && connection.subscriptions.size >= LIVE_MAX_SUBSCRIPTIONS) return false
        if (existing) unsubscribe(connection, topic)
        const subscription: LiveTopicSubscription = {
            connection,
            topic,
            query,
            queryText,
            timer: null,
            abortController: null,
            abortTimer: null,
            inflight: false,
            pending: null,
            lastComparison: null,
            active: true,
        }
        connection.subscriptions.set(topic, subscription)
        if (isProxyLiveTopic(topic)) {
            let group = proxyGroups.get(topic)
            if (!group) {
                const created: ProxyLiveSamplingGroup = {
                    subscriptions: new Set(),
                    timer: setInterval(
                        () => requestProxyGroup(topic, created),
                        LIVE_INTERVALS[topic],
                    ),
                    running: false,
                    pending: false,
                }
                group = created
                proxyGroups.set(topic, group)
            }
            group.subscriptions.add(subscription)
        } else {
            subscription.timer = setInterval(
                () => requestSample(subscription),
                LIVE_INTERVALS[topic],
            )
            individualSamplers += 1
        }
        // A new or replaced subscription needs a fresh read independent of the current group sample.
        requestSample(subscription)
        return true
    }

    function dispose(connection: LiveConnectionData): void {
        for (const topic of connection.subscriptions.keys()) unsubscribe(connection, topic)
        connection.handshakeAbortController?.abort()
        connection.handshakeAbortController = null
    }

    function sampleChangedTopics(topics?: readonly LiveTopic[]): void {
        const changed = topics ? new Set(topics) : undefined
        for (const [topic, group] of proxyGroups) {
            if (!changed || changed.has(topic)) requestProxyGroup(topic, group)
        }
        for (const connection of connections) {
            for (const subscription of connection.subscriptions.values()) {
                if (
                    !isProxyLiveTopic(subscription.topic) &&
                    (!changed || changed.has(subscription.topic))
                )
                    requestSample(subscription)
            }
        }
    }

    const manager: LiveSubscriptionManager = {
        /** Wait until every admitted underlying read releases its permit; callers must stop admission before claiming a completed drain. */
        async drainResources() {
            while (outstanding.size > 0) {
                // oxlint-disable-next-line no-await-in-loop -- All admitted reads must settle before claiming a completed drain.
                await Promise.allSettled(outstanding)
            }
        },
        connections,
        get samplingGroupCount() {
            return proxyGroups.size + individualSamplers
        },
        sample,
        sampleChangedTopics,
        subscribe,
        unsubscribe,
        dispose,
        resourceUsage: admission.snapshot,
        acquireResource,
    }
    return manager
}
