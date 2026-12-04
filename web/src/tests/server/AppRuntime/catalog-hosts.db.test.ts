import { randomUUID } from 'node:crypto'
import { expect, test } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { hostDomains, proxyHosts } from '@/db/schema.ts'
import {
    CATALOG_PROXY_HOST_PAGE_SIZE,
    listCatalogProxyHosts,
} from '@/server/AppRuntime/catalog/hosts.server.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import { getDatabaseUrl } from '@/server/env.server.ts'

const integrationTest =
    process.env.RENTNERPROXY_DATABASE_INTEGRATION === '1' && getDatabaseUrl() !== null
        ? test
        : test.skip

function host(id: string, enabled: boolean) {
    return {
        id,
        forwardScheme: 'http' as const,
        forwardHost: '172.22.0.5',
        forwardPort: 8080,
        enabled,
    }
}

integrationTest('lists the proxy hosts an Owner can approve by their first domain', async () => {
    const [named, disabled, unnamed] = [randomUUID(), randomUUID(), randomUUID()]
    const ids: string[] = [named, disabled, unnamed]
    const suffix = named.slice(0, 8)
    await getAuthDatabase().transaction(async (transaction) => {
        await transaction
            .insert(proxyHosts)
            .values([host(named, true), host(disabled, false), host(unnamed, true)])
        await transaction.insert(hostDomains).values([
            { proxyHostId: named, domain: `zz-${suffix}.example.com` },
            { proxyHostId: named, domain: `aa-${suffix}.example.com` },
            { proxyHostId: disabled, domain: `mm-${suffix}.example.com` },
        ])
    })
    try {
        const { hosts } = await listCatalogProxyHosts({})
        const listed = hosts.filter((row) => ids.includes(row.id))
        // A host without a domain has nothing to show and is not offered.
        expect(listed).toEqual([
            { id: named, hostname: `aa-${suffix}.example.com`, enabled: true },
            { id: disabled, hostname: `mm-${suffix}.example.com`, enabled: false },
        ])
    } finally {
        await getAuthDatabase().delete(proxyHosts).where(inArray(proxyHosts.id, ids))
    }
})

integrationTest(
    'paginates named hosts and includes a selected host beyond the first page',
    async () => {
        const prefix = 'paged-' + randomUUID().slice(0, 8)
        const rows = Array.from({ length: CATALOG_PROXY_HOST_PAGE_SIZE + 1 }, (_, index) => ({
            id: randomUUID(),
            domain: `${prefix}-${String(index).padStart(4, '0')}.example.com`,
        }))
        const existing = rows.at(-1)!
        const selectedHost = { id: existing.id, hostname: existing.domain, enabled: true }
        const db = getAuthDatabase()
        await db.transaction(async (transaction) => {
            await transaction.insert(proxyHosts).values(rows.map(({ id }) => host(id, true)))
            await transaction
                .insert(hostDomains)
                .values(rows.map(({ id, domain }) => ({ proxyHostId: id, domain })))
        })
        try {
            const first = await listCatalogProxyHosts({ after: prefix })
            expect(first.hosts).toHaveLength(CATALOG_PROXY_HOST_PAGE_SIZE)
            expect(first.hosts).not.toContainEqual(selectedHost)
            expect(first.nextAfter).toBe(first.hosts.at(-1)!.hostname)

            const approved = await listCatalogProxyHosts({ ids: [existing.id, randomUUID()] })
            expect(approved).toEqual({ hosts: [selectedHost], nextAfter: null })

            const next = await listCatalogProxyHosts({ after: first.nextAfter! })
            expect(next.hosts).toContainEqual(selectedHost)
            const previousIds = new Set(first.hosts.map(({ id }) => id))
            expect(next.hosts.some(({ id }) => previousIds.has(id))).toBe(false)
        } finally {
            await db.delete(proxyHosts).where(
                inArray(
                    proxyHosts.id,
                    rows.map(({ id }) => id),
                ),
            )
        }
    },
)
