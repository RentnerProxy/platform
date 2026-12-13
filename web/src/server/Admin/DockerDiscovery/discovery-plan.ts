import type {
    DiscoveryRegistry,
    DiscoveryRow,
    DiscoveryCandidate,
} from '@/lib/DockerDiscovery/Types/management.types.ts'
import type { DockerDiscoverySnapshot } from '@/lib/DockerDiscovery/Types/docker-discovery.types.ts'
import type { DiscoveryInventory, DiscoveryPlan } from './Types/discovery-plan.types.ts'
import { createProxyHostInputSchema } from '@/features/Admin/ProxyHostManagement/validation.ts'

export function discoveryHash(value: unknown): string {
    return new Bun.CryptoHasher('sha256').update(JSON.stringify(value)).digest('hex')
}
export function discoveryEndpointHash(endpoint: string): string {
    // The connector uses the validated socket path literally. All Unix URLs have origin "null".
    return discoveryHash(endpoint.startsWith('unix:') ? endpoint : new URL(endpoint).origin)
}
const LEGACY_SOCKET_HASH = discoveryHash('null')

/** Old Unix connections have no verifiable daemon identity until the next approval. */
export function discoverySyncEnabled(registry: DiscoveryRegistry) {
    return registry.enabled && registry.endpointHash !== LEGACY_SOCKET_HASH
}

export function discoverySourceKey(endpoint: string, sourceId: string): string {
    return discoveryHash([discoveryEndpointHash(endpoint), sourceId])
}
function candidateHostInput(
    candidate: DiscoveryCandidate,
    host: DiscoveryInventory['hosts'][number] | null,
) {
    return createProxyHostInputSchema.safeParse({
        domains: candidate.domains,
        forwardScheme: candidate.target?.scheme,
        forwardHost: candidate.target?.address,
        forwardPort: candidate.target?.port,
        certificateId: candidate.certificateId,
        accessPolicyId: candidate.accessPolicyId,
        enabled: host?.enabled ?? true,
        forceHttps: host?.forceHttps ?? false,
        verifyUpstreamTls: true,
        upstreamTlsServerName: candidate.upstreamTlsServerName,
        trustedCaId: host?.trustedCaId ?? null,
    })
}
/** Bind both app-owned scans and legacy plans to the same host and connector inputs. */
export function discoveryPreviewToken(
    snapshot: DockerDiscoverySnapshot | null,
    registry: DiscoveryRegistry,
    inventory: DiscoveryInventory,
) {
    return discoveryHash({
        configuration: snapshot?.configuration,
        status: snapshot?.status,
        stale: snapshot?.stale,
        candidates: snapshot?.candidates,
        registry,
        hosts: inventory.hosts.map((host) => ({ ...host, certificateJob: undefined })),
        occupied: inventory.domains,
        rejections: inventory.rejections,
    })
}

export function createDiscoveryPlan(
    snapshot: DockerDiscoverySnapshot | null,
    registry: DiscoveryRegistry,
    inventory: DiscoveryInventory,
): DiscoveryPlan {
    const rows: DiscoveryRow[] = []
    const changes: DiscoveryPlan['changes'][number][] = []
    const settled: string[] = []
    const observed = new Set<string>()
    const endpoint = snapshot?.configuration.settings.endpoint
    const complete =
        snapshot?.status === 'ready' &&
        !snapshot.stale &&
        !snapshot.error &&
        snapshot.configuration.settings.enabled &&
        Boolean(endpoint)
    const socketHash = endpoint?.startsWith('unix:') ? discoveryEndpointHash(endpoint) : null
    const canReviewSocket =
        complete &&
        socketHash !== null &&
        snapshot.configuration.revision === registry.connectorRevision &&
        (registry.endpointHash === LEGACY_SOCKET_HASH || registry.endpointHash === socketHash)
    const hosts = new Map(inventory.hosts.map((host) => [host.id, host]))
    const occupied = new Map(inventory.domains.map((entry) => [entry.domain, entry.proxyHostId]))
    const ownersByKey = new Map<string, DiscoveryRegistry['owners'][number]>()
    const ambiguousKeys = new Set<string>()
    const managedHosts = new Set<string>()
    const ambiguousHosts = new Set<string>()
    for (const owner of registry.owners) {
        if (ownersByKey.has(owner.key)) ambiguousKeys.add(owner.key)
        else ownersByKey.set(owner.key, owner)
        if (owner.state === 'detached') continue
        if (managedHosts.has(owner.hostId)) ambiguousHosts.add(owner.hostId)
        managedHosts.add(owner.hostId)
    }
    const resultsByKey = new Map<string, DiscoveryRegistry['results'][number]>()
    for (const result of registry.results) {
        if (!resultsByKey.has(result.key)) resultsByKey.set(result.key, result)
    }
    const counts = new Map<string, number>()
    for (const candidate of snapshot?.candidates ?? []) {
        if (candidate.sourceId)
            counts.set(candidate.sourceId, (counts.get(candidate.sourceId) ?? 0) + 1)
    }
    for (const candidate of snapshot?.candidates ?? []) {
        const sourceId = candidate.sourceId ?? `container:${candidate.containerId}`
        const currentKey = discoverySourceKey(endpoint ?? 'http://unavailable.invalid', sourceId)
        const oldSocketKey =
            socketHash && candidate.sourceId ? discoveryHash([LEGACY_SOCKET_HASH, sourceId]) : null
        // Never infer which daemon supplied an older binding from its source name. Reserve
        // the name until an operator reviews the host. A detached entry stays detached.
        const legacy = oldSocketKey !== null && ownersByKey.has(oldSocketKey)
        const key = legacy ? oldSocketKey : currentKey
        observed.add(key)
        const owner = ownersByKey.get(key)
        const host = owner ? (hosts.get(owner.hostId) ?? null) : null
        const issues: string[] = [...candidate.issues]
        if (
            owner &&
            (owner.sourceId !== sourceId ||
                ambiguousKeys.has(key) ||
                ambiguousHosts.has(owner.hostId) ||
                host?.appManaged ||
                (legacy && ownersByKey.has(currentKey)))
        )
            issues.push('ownership_conflict')
        if (!candidate.sourceId && !issues.includes('invalid_source')) issues.push('invalid_source')
        const rejection = inventory.rejections?.[candidate.containerId]
        if (rejection) issues.push(rejection)
        if (
            candidate.sourceId &&
            (counts.get(candidate.sourceId) ?? 0) > 1 &&
            !issues.includes('source_conflict')
        )
            issues.push('source_conflict')
        if (
            candidate.domains.some(
                (domain) => occupied.has(domain) && occupied.get(domain) !== owner?.hostId,
            )
        )
            issues.push('domain_conflict')
        if (owner && !host && owner.state !== 'detached') issues.push('host_missing')
        const input = candidateHostInput(candidate, host)
        if (!input.success && issues.length === 0) issues.push('invalid_input')
        const review =
            legacy &&
            canReviewSocket &&
            owner &&
            owner.state !== 'detached' &&
            host &&
            hosts.size === inventory.hosts.length &&
            issues.length === 0 &&
            host.domains.length > 0 &&
            JSON.stringify(host.domains.toSorted()) === JSON.stringify(owner.domains.toSorted()) &&
            host.domains.every((domain) => occupied.get(domain) === host.id)
        if (legacy && owner?.state !== 'detached') issues.unshift('socket_review_required')
        let state: DiscoveryRow['state'] = !complete
            ? 'unavailable'
            : owner?.state === 'detached'
              ? 'detached'
              : issues.includes('container_not_running') &&
                  issues.every((issue) =>
                      ['container_not_running', 'missing_address', 'missing_network'].includes(
                          issue,
                      ),
                  )
                ? 'stopped'
                : issues.length > 0
                  ? 'conflicted'
                  : !host
                    ? 'create'
                    : 'current'
        if (input.success && state === 'current' && host) {
            const desired = input.data
            if (
                JSON.stringify(host.domains.toSorted()) !==
                    JSON.stringify(desired.domains.toSorted()) ||
                host.forwardHost !== desired.forwardHost ||
                host.forwardPort !== desired.forwardPort ||
                host.forwardScheme !== desired.forwardScheme ||
                host.certificateId !== desired.certificateId ||
                (host.accessPolicyId ?? null) !== desired.accessPolicyId ||
                host.upstreamTlsServerName !== desired.upstreamTlsServerName ||
                !host.verifyUpstreamTls
            )
                state = 'update'
        }
        if (input.success && (state === 'create' || state === 'update'))
            changes.push({ key, candidate, host, input: input.data })
        if (state === 'current') settled.push(key)
        // Errors from reference validation remain visible until a successful retry.
        const error = resultsByKey.get(key)?.error ?? owner?.error
        if (error && !issues.includes(error)) issues.push(error)
        rows.push({
            key,
            sourceId,
            containerId: candidate.containerId,
            hostId: owner?.hostId ?? null,
            domains: candidate.domains,
            ...(review && host && { socketBinding: { domains: host.domains } }),
            certificateId: host ? host.certificateId : candidate.certificateId,
            target: candidate.target,
            state: error && ['current', 'create', 'update'].includes(state) ? 'conflicted' : state,
            issues: [...new Set(issues)],
        })
    }
    for (const owner of registry.owners) {
        if (observed.has(owner.key)) continue
        const host = hosts.get(owner.hostId)
        rows.push({
            key: owner.key,
            sourceId: owner.sourceId,
            containerId: owner.containerId,
            hostId: owner.hostId,
            domains: owner.domains,
            ...(host ? { certificateId: host.certificateId } : {}),
            target: null,
            state:
                owner.state === 'detached'
                    ? 'detached'
                    : complete &&
                        endpoint &&
                        owner.key === discoverySourceKey(endpoint, owner.sourceId)
                      ? 'orphaned'
                      : 'unavailable',
            issues: owner.error ? [owner.error] : [],
        })
    }
    rows.sort(
        (a, b) =>
            a.key.localeCompare(b.key) || (a.containerId ?? '').localeCompare(b.containerId ?? ''),
    )
    return {
        rows,
        changes,
        settled,
        previewToken: discoveryPreviewToken(snapshot, registry, inventory),
    }
}
