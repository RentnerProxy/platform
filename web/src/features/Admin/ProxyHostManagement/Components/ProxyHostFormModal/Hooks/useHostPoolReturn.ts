import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef } from 'react'
import {
    previewHostPoolReturnHandler,
    returnHostPoolToPlatformHandler,
} from '@/features/AppUi/HostPoolEditor/middleware.ts'
import { invalidateProxyHostManagementCache } from '@/lib/Admin/ProxyHostManagement/proxyHostManagementCache.ts'

export default function useHostPoolReturn(hostId: string | undefined, onReturned: () => void) {
    const client = useQueryClient()
    const active = useRef<{ hostId: string; onReturned: () => void } | null>(null)
    const returning = useRef(false)
    const returnedHost = useRef<string | null>(null)
    useLayoutEffect(() => {
        active.current = hostId ? { hostId, onReturned } : null
        return () => {
            active.current = null
        }
    }, [hostId, onReturned])

    const preview = useMutation({
        mutationFn: (target: string) => previewHostPoolReturnHandler({ data: { hostId: target } }),
    })
    const proof = preview.variables === hostId && preview.data?.ok ? preview.data.data : null
    const release = useMutation({
        mutationFn: (data: { hostId: string; confirmation: string }) =>
            returnHostPoolToPlatformHandler({ data }),
        onSuccess: async (result, target) => {
            if (!result.ok) return
            // Mutation-level invalidation runs even if the whole modal closes.
            returnedHost.current = target.hostId
            await invalidateProxyHostManagementCache(client)
            if (active.current?.hostId === target.hostId) active.current.onReturned()
        },
        onSettled: () => {
            returning.current = false
        },
    })
    const isLocked = () => returning.current || returnedHost.current === hostId
    const pending = preview.isPending || release.isPending
    const error =
        (release.data?.ok === false && release.data.message) ||
        (preview.data?.ok === false && preview.data.message) ||
        ((preview.isError || release.isError) && 'appUi.saveFailed')
    return {
        state: {
            proof,
            pending,
            error,
            returning: release.isPending,
            returned: release.variables?.hostId === hostId && release.data?.ok === true,
        },
        handler: {
            isLocked,
            preview: () => {
                if (hostId && !pending && !isLocked()) preview.mutate(hostId)
            },
            cancel: () => {
                preview.reset()
                release.reset()
            },
            confirm: () => {
                if (!hostId || !proof || pending || isLocked()) return
                returning.current = true
                release.mutate({ hostId, confirmation: proof.confirmation })
            },
        },
    }
}
