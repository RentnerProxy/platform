import type { AuditEventInput } from '@/lib/Admin/AuditLogs/Types/audit-events.types.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'
import { LIVE_TOPICS, PROXY_LIVE_TOPICS } from '@/config/realtime.config.ts'

/** Match the data dependencies of the live selectors, including their shared proxy digest. */
export function topicsForAuditedMutation(event: AuditEventInput): readonly LiveTopic[] {
    const fields = event.metadata?.changedFields
    switch (event.resource) {
        // A data-only subscriber may not receive app-events, so reauthorize all live topics
        // when a committed mutation can change access to an existing session.
        case 'role':
            return event.action === 'update' && (!fields || fields.includes('permissions'))
                ? LIVE_TOPICS
                : []
        case 'user':
            return event.action === 'enable' ||
                event.action === 'disable' ||
                event.action === 'delete' ||
                (event.action === 'update' &&
                    (!fields ||
                        fields.some((field) =>
                            ['status', 'email', 'roles', 'permissions'].includes(field),
                        )))
                ? LIVE_TOPICS
                : []
        case 'session':
            return event.action === 'logout' ? LIVE_TOPICS : []
        case 'password':
            return event.action === 'update' || event.action === 'reset' ? LIVE_TOPICS : []
        case 'totp':
            return event.action === 'enable' || event.action === 'disable' ? LIVE_TOPICS : []
        case 'recovery-codes':
            return event.action === 'rotate' ? LIVE_TOPICS : []
        case 'passkey':
            return event.action === 'create' ? LIVE_TOPICS : []
        case 'proxy-host':
        case 'redirect-host': {
            if (fields?.length === 1 && fields[0] === 'tags')
                return [event.resource === 'proxy-host' ? 'proxy-hosts' : 'redirect-hosts']
            const certificateAssignments =
                fields?.includes('certificate') ??
                (event.action === 'create' ||
                    event.action === 'update' ||
                    event.action === 'delete')
            return [
                ...PROXY_LIVE_TOPICS,
                'docker-discovery',
                ...(event.resource === 'proxy-host' ? ['forward-auth' as const] : []),
                ...(certificateAssignments ? ['certificates' as const] : []),
            ]
        }
        case 'access-policy':
            return [...PROXY_LIVE_TOPICS, 'forward-auth', 'docker-discovery']
        case 'basic-auth-account':
        case 'trusted-ca':
            return PROXY_LIVE_TOPICS
        case 'proxy-host-settings':
            return fields?.length === 1 && fields[0] === 'tags'
                ? ['proxy-hosts']
                : [...PROXY_LIVE_TOPICS, 'forward-auth']
        case 'proxy-runtime-settings':
            if (event.metadata?.setting === 'notifications') return []
            return [...PROXY_LIVE_TOPICS, 'forward-auth']
        case 'proxy-runtime':
            return [...PROXY_LIVE_TOPICS, 'forward-auth']
        case 'certificate':
            return ['certificates', 'proxy-hosts', 'docker-discovery']
        case 'crowdsec':
            return ['crowdsec-configuration', 'crowdsec-dashboard']
        case 'npm-import':
        case 'config-import':
            return event.action === 'import' && event.metadata?.count !== 0
                ? [...PROXY_LIVE_TOPICS, 'certificates', 'docker-discovery', 'forward-auth']
                : []
        case 'security-settings': {
            if (fields?.includes('oidcProviders')) return LIVE_TOPICS
            const topics: LiveTopic[] = []
            if (fields?.includes('dnsConnections')) topics.push('dns-connections')
            if (fields?.includes('ddns')) topics.push('ddns')
            if (fields?.includes('dockerDiscovery')) topics.push('docker-discovery', 'proxy-hosts')
            return topics
        }
        default:
            return []
    }
}
