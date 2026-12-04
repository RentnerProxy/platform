import { AsyncLocalStorage } from 'node:async_hooks'
import { PROXY_LIVE_TOPICS } from '@/config/realtime.config.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'
import type { ProxyLiveRevisionSample, ProxyLiveTopic } from './Types/proxy-live-revision.types.ts'

const proxyTopics: ReadonlySet<LiveTopic> = new Set(PROXY_LIVE_TOPICS)

// The WebSocket transport and the snapshot route are built as separate server bundles.
declare global {
    var rentnerproxyProxyLiveSampling: AsyncLocalStorage<ProxyLiveRevisionSample> | undefined
}

const sampling = (globalThis.rentnerproxyProxyLiveSampling ??= new AsyncLocalStorage())

export function isProxyLiveTopic(topic: LiveTopic): topic is ProxyLiveTopic {
    return proxyTopics.has(topic)
}

export function withProxyLiveSample<T>(sample: ProxyLiveRevisionSample, read: () => T): T {
    return sampling.run(sample, read)
}

/** Call only after authorizing this request. The shared result is a system-wide revision. */
export function readProxyLiveSample(
    topic: ProxyLiveTopic,
    read: () => Promise<{ revision: string }>,
): Promise<{ revision: string }> {
    const sample = sampling.getStore()
    if (sample?.topic !== topic) return read()
    return (sample.result ??= read())
}
