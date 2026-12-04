import { useState } from 'react'
import {
    grantApproval,
    grantDraft,
    grantDraftComplete,
    isSupportGrant,
    updateGrantDraft,
    type GrantDraftItem,
} from '@/lib/AppCatalog/grantApproval.ts'
import type { CatalogApprovalRequest } from '../Types/app-catalog.types.ts'
import useCatalogProxyHosts, { useCatalogProxyHostsById } from './useCatalogProxyHosts.ts'

export default function useGrantApprovalLogic(request: CatalogApprovalRequest) {
    const [draft, setDraft] = useState(() =>
        grantDraft(request.requested, request.permissionKeys, request.previous),
    )
    const needsHosts = draft.some((item) => item.selectable && !item.allHosts)
    const { hosts, isLoading, isError, pagination } = useCatalogProxyHosts(needsHosts)
    // A selected host may move to another page while the dialog is open.
    const unlisted = draft.flatMap(({ selectable, allHosts, resources }) =>
        selectable && !allHosts ? resources.filter((id) => !hosts?.has(id)) : [],
    )
    const selected = useCatalogProxyHostsById(needsHosts && hosts !== undefined, unlisted)
    const options = new Map(hosts)
    for (const host of selected.hosts) options.set(host.id, host)
    const exists = (id: string) => options.has(id)
    const rows = draft.map((item, index) => ({
        item,
        index,
        resources: item.resources.filter(exists),
    }))
    const hostsReady = hosts !== undefined && !selected.isLoading && !selected.isError
    const complete = (!needsHosts || hostsReady) && grantDraftComplete(draft, exists)

    return {
        state: {
            capabilities: rows.filter(({ item }) => !isSupportGrant(item.capability)),
            support: rows.filter(({ item }) => isSupportGrant(item.capability)),
            hosts: [...options.values()],
            hostsLoading: isLoading || selected.isLoading,
            hostsFailed: isError || selected.isError,
            hostPagination: pagination,
            complete,
        },
        handler: {
            handleChange: (
                index: number,
                change: Partial<
                    Pick<
                        GrantDraftItem,
                        'allowService' | 'permissionKey' | 'resources' | 'allHosts'
                    >
                >,
            ) => setDraft((current) => updateGrantDraft(current, index, change)),
            handleApprove: () => {
                if (complete) request.submit(grantApproval(draft, exists))
            },
        },
    }
}
