import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { APP_CATALOG_MAX_GRANTS } from '@/lib/AppCatalog/contract.ts'
import type { CatalogProxyHostQuery } from '@/lib/AppCatalog/grantApproval.ts'
import { getAppCatalogProxyHostsHandler } from '../middleware.ts'

async function fetchHostPage(data: CatalogProxyHostQuery, signal: AbortSignal) {
    const page = await getAppCatalogProxyHostsHandler({ data, signal })
    if (page === 'forbidden') throw new Error('forbidden')
    return page
}

/** The proxy hosts an Owner can approve for apps, loaded only while `enabled`. */
export default function useCatalogProxyHosts(enabled: boolean) {
    const query = useInfiniteQuery({
        queryKey: ['app-catalog', 'proxy-hosts'],
        initialPageParam: undefined as string | undefined,
        queryFn: ({ pageParam, signal }) => fetchHostPage({ after: pageParam }, signal),
        getNextPageParam: (page) => page.nextAfter ?? undefined,
        enabled,
        retry: false,
        staleTime: 30_000,
    })
    const hosts = useMemo(() => {
        if (!query.data) return undefined
        return new Map(
            query.data.pages.flatMap((page) => page.hosts.map((host) => [host.id, host] as const)),
        )
    }, [query.data])
    return {
        hosts,
        isLoading: enabled && query.isPending,
        isError: query.isLoadingError,
        pagination:
            enabled && query.hasNextPage
                ? {
                      loading: query.isFetching,
                      failed: query.isFetchNextPageError,
                      loadMore: () => void query.fetchNextPage({ cancelRefetch: false }),
                  }
                : undefined,
    }
}

/** Resolve selected hosts regardless of their position in the browseable pages. */
export function useCatalogProxyHostsById(enabled: boolean, selectedIds: readonly string[]) {
    const ids = [...new Set(selectedIds)].toSorted()
    const active = enabled && ids.length > 0
    const query = useQuery({
        queryKey: ['app-catalog', 'proxy-host-ids', ids],
        queryFn: async ({ signal }) => {
            const batches = Array.from(
                { length: Math.ceil(ids.length / APP_CATALOG_MAX_GRANTS) },
                (_, index) => {
                    const start = index * APP_CATALOG_MAX_GRANTS
                    return fetchHostPage(
                        { ids: ids.slice(start, start + APP_CATALOG_MAX_GRANTS) },
                        signal,
                    )
                },
            )
            return (await Promise.all(batches)).flatMap((page) => page.hosts)
        },
        enabled: active,
        retry: false,
        staleTime: 30_000,
    })
    return {
        hosts: query.data ?? [],
        isLoading: active && query.isPending,
        isError: active && query.isLoadingError,
    }
}
