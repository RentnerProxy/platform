import '@tanstack/react-start/server-only'

import { inArray } from 'drizzle-orm'
import { proxyHosts } from '@/db/schema.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'

export const proxyHostRoutingColumns = {
    id: proxyHosts.id,
    forwardScheme: proxyHosts.forwardScheme,
    forwardHost: proxyHosts.forwardHost,
    forwardPort: proxyHosts.forwardPort,
    upstreamPool: proxyHosts.upstreamPool,
    certificateId: proxyHosts.certificateId,
    forceHttps: proxyHosts.forceHttps,
    verifyUpstreamTls: proxyHosts.verifyUpstreamTls,
    upstreamTlsServerName: proxyHosts.upstreamTlsServerName,
    trustedCaId: proxyHosts.trustedCaId,
    accessPolicyId: proxyHosts.accessPolicyId,
}

export const proxyHostSummaryColumns = {
    ...proxyHostRoutingColumns,
    createdAt: proxyHosts.createdAt,
    enabled: proxyHosts.enabled,
    updatedAt: proxyHosts.updatedAt,
}

/** Read the matching IDs without loading host configuration or domains. */
export async function readExistingProxyHostIdsInTransaction(
    transaction: AuthTransaction,
    ids: readonly string[],
): Promise<string[]> {
    if (ids.length === 0) return []
    const rows = await transaction
        .select({ id: proxyHosts.id })
        .from(proxyHosts)
        .where(inArray(proxyHosts.id, [...ids]))
    return rows.map(({ id }) => id)
}
