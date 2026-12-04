import type { PermissionKey } from '@/config/Types/permissions-config.types.ts'
import type { ProxyRuntimeStatus } from '@/lib/ProxyRuntime/Types/proxy-runtime.types.ts'
import type { PROXY_LIVE_TOPICS } from '@/config/realtime.config.ts'

export type ProxyLiveTopic = (typeof PROXY_LIVE_TOPICS)[number]

export interface ProxyLiveRevisionSample {
    readonly topic: ProxyLiveTopic
    result?: Promise<{ revision: string }>
}

export interface ProxyLiveRevisionDependencies {
    authorize: (permission: PermissionKey) => Promise<unknown>
    readDigest: (topic: ProxyLiveTopic) => Promise<string>
    readRuntime: () => Promise<ProxyRuntimeStatus | null>
}
