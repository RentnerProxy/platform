import '@tanstack/react-start/server-only'

import { inArray, sql } from 'drizzle-orm'
import { legacyFeatureHandoffs } from '@/db/schema.ts'
import type { CatalogSnapshot } from '@/lib/AppCatalog/contract.ts'
import { appProviderProfiles } from '@/lib/AppUi/identifiers.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'

async function readCatalogHandoffs(
    installationIds: string[],
    signal: AbortSignal,
    deadline: number,
) {
    const aborted = Promise.withResolvers<never>()
    const onAbort = () => aborted.reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
        const query = getAuthDatabase().transaction(
            async (transaction) => {
                signal.throwIfAborted()
                const remainingMs = Math.floor(deadline - performance.now())
                if (remainingMs <= 0)
                    throw new DOMException('Catalog deadline elapsed.', 'TimeoutError')
                const budget = `${remainingMs}ms`
                await transaction.execute(
                    sql`select set_config('statement_timeout', ${budget}, true),
                        set_config('transaction_timeout', ${budget}, true)`,
                )
                signal.throwIfAborted()
                return await transaction
                    .select({
                        domain: legacyFeatureHandoffs.domain,
                        installationId: legacyFeatureHandoffs.installationId,
                        state: legacyFeatureHandoffs.state,
                    })
                    .from(legacyFeatureHandoffs)
                    .where(inArray(legacyFeatureHandoffs.installationId, installationIds))
            },
            { accessMode: 'read only' },
        )
        return await Promise.race([query, aborted.promise])
    } finally {
        signal.removeEventListener('abort', onAbort)
    }
}

export async function withCatalogHandoffState(
    snapshot: CatalogSnapshot,
    signal: AbortSignal,
    deadline: number,
): Promise<CatalogSnapshot> {
    signal.throwIfAborted()
    if (snapshot.installations.length === 0) return snapshot

    const rows = await readCatalogHandoffs(
        snapshot.installations.map(({ installationId }) => installationId),
        signal,
        deadline,
    )
    signal.throwIfAborted()
    const handoffByDomain = new Map(rows.map((row) => [row.domain, row]))
    return {
        ...snapshot,
        installations: snapshot.installations.flatMap((installation) => {
            const domains = appProviderProfiles.filter(
                (domain) =>
                    handoffByDomain.get(domain)?.installationId === installation.installationId,
            )
            const openHandoffs = domains.filter(
                (domain) => handoffByDomain.get(domain)?.state === 'exported',
            )
            if (installation.state === 'interrupted' && openHandoffs.length === 0) return []
            return [
                {
                    ...installation,
                    providerDependencies: domains.filter(
                        (domain) => handoffByDomain.get(domain)?.state === 'committed',
                    ),
                    openHandoffs,
                },
            ]
        }),
    }
}
