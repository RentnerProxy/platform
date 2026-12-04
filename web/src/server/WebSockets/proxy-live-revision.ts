import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { ProxyRuntimeStatus } from '@/lib/ProxyRuntime/Types/proxy-runtime.types.ts'
import { readProxyLiveSample } from './proxy-live-sampling.ts'
import type {
    ProxyLiveRevisionDependencies,
    ProxyLiveTopic,
} from './Types/proxy-live-revision.types.ts'

const permissions = {
    'proxy-hosts': PERMISSIONS.PROXY_HOSTS_VIEW,
    'redirect-hosts': PERMISSIONS.REDIRECT_HOSTS_VIEW,
    'access-policies': PERMISSIONS.ACCESS_POLICIES_VIEW,
} as const

/**
 * The runtime state the host pages show. The recovery telemetry counts worker ticks and their age
 * on every read, so it would make each poll a new revision and refetch the pages every time.
 */
function shownRuntime(runtime: ProxyRuntimeStatus | null) {
    if (!runtime) return null
    const { available, running, activeRevision, lastApplyAt } = runtime
    return { available, running, activeRevision, lastApplyAt }
}

export function createProxyLiveRevisionReader(dependencies: ProxyLiveRevisionDependencies) {
    return async (topic: ProxyLiveTopic): Promise<{ revision: string }> => {
        await dependencies.authorize(permissions[topic])
        return readProxyLiveSample(topic, async () => {
            const [digest, runtime] = await Promise.allSettled([
                dependencies.readDigest(topic),
                dependencies.readRuntime(),
            ])
            if (digest.status === 'rejected') throw digest.reason
            if (runtime.status === 'rejected') throw runtime.reason
            if (!/^[a-f0-9]{64}$/.test(digest.value))
                throw new Error('Invalid live database digest')
            return {
                revision: new Bun.CryptoHasher('sha256')
                    .update(
                        JSON.stringify({
                            version: 1,
                            topic,
                            digest: digest.value,
                            runtime: shownRuntime(runtime.value),
                        }),
                    )
                    .digest('hex'),
            }
        })
    }
}
