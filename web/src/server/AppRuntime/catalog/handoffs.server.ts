import '@tanstack/react-start/server-only'

import { inArray } from 'drizzle-orm'
import { legacyFeatureHandoffs } from '@/db/schema.ts'
import type { CatalogSnapshot } from '@/lib/AppCatalog/contract.ts'
import { appProviderProfiles } from '@/lib/AppUi/identifiers.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'

export async function withCatalogHandoffState(snapshot: CatalogSnapshot): Promise<CatalogSnapshot> {
    if (snapshot.installations.length === 0) return snapshot

    const rows = await getAuthDatabase()
        .select({
            domain: legacyFeatureHandoffs.domain,
            installationId: legacyFeatureHandoffs.installationId,
            state: legacyFeatureHandoffs.state,
        })
        .from(legacyFeatureHandoffs)
        .where(
            inArray(
                legacyFeatureHandoffs.installationId,
                snapshot.installations.map(({ installationId }) => installationId),
            ),
        )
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
