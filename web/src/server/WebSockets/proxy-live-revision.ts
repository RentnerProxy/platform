import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { ProxyRuntimeStatus } from '@/lib/ProxyRuntime/Types/proxy-runtime.types.ts'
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
        const [digest, runtime] = await Promise.all([
            dependencies.readDigest(topic),
            dependencies.readRuntime(),
        ])
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid live database digest')
        return {
            revision: new Bun.CryptoHasher('sha256')
                .update(
                    JSON.stringify({ version: 1, topic, digest, runtime: shownRuntime(runtime) }),
                )
                .digest('hex'),
        }
    }
}
