import '@tanstack/react-start/server-only'

import { and, asc, gt, inArray, isNotNull, sql } from 'drizzle-orm'
import { hostDomains, proxyHosts } from '@/db/schema.ts'
import type { CatalogProxyHostPage, CatalogProxyHostQuery } from '@/lib/AppCatalog/grantApproval.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'

export const CATALOG_PROXY_HOST_PAGE_SIZE = 1_000

const hostname = sql<string>`(select d.domain from ${hostDomains} d
    where d.proxy_host_id = "proxy_hosts"."id" order by d.domain limit 1)`
const hasHostname = isNotNull(hostname)

function catalogProxyHosts() {
    return getAuthDatabase()
        .select({ id: proxyHosts.id, hostname, enabled: proxyHosts.enabled })
        .from(proxyHosts)
}

/** Load a page ordered by unique first domain or resolve selected host IDs. */
export async function listCatalogProxyHosts(
    query: CatalogProxyHostQuery,
): Promise<CatalogProxyHostPage> {
    if ('ids' in query) {
        const hosts =
            query.ids.length === 0
                ? []
                : await catalogProxyHosts().where(
                      and(hasHostname, inArray(proxyHosts.id, query.ids)),
                  )
        return { hosts, nextAfter: null }
    }

    const { after } = query
    const rows = await catalogProxyHosts()
        .where(after === undefined ? hasHostname : gt(hostname, after))
        .orderBy(asc(hostname))
        .limit(CATALOG_PROXY_HOST_PAGE_SIZE + 1)
    const hosts = rows.slice(0, CATALOG_PROXY_HOST_PAGE_SIZE)
    return {
        hosts,
        nextAfter: rows.length > hosts.length ? hosts.at(-1)!.hostname : null,
    }
}
