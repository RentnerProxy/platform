import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
    previewHostPoolReturnHandler,
    returnHostPoolToPlatformHandler,
} from '@/features/AppUi/HostPoolEditor/middleware.ts'
import { invalidateProxyHostManagementCache } from '@/lib/Admin/ProxyHostManagement/proxyHostManagementCache.ts'

export default function useHostPoolReturn(hostId: string, onReturned: () => void) {
    const client = useQueryClient()
    const preview = useMutation({
        mutationFn: () => previewHostPoolReturnHandler({ data: { hostId } }),
    })
    const proof = preview.data?.ok ? preview.data.data : null
    const release = useMutation({
        mutationFn: (confirmation: string) =>
            returnHostPoolToPlatformHandler({ data: { hostId, confirmation } }),
        onSuccess: async (result) => {
            if (result.ok) await invalidateProxyHostManagementCache(client)
        },
    })
    const pending = preview.isPending || release.isPending
    const error =
        (release.data?.ok === false && release.data.message) ||
        (preview.data?.ok === false && preview.data.message) ||
        ((preview.isError || release.isError) && 'appUi.saveFailed')
    return {
        state: { proof, pending, error, returned: release.data?.ok === true },
        handler: {
            preview: () => preview.mutate(),
            cancel: () => {
                preview.reset()
                release.reset()
            },
            confirm: () => {
                if (proof && !pending)
                    release.mutate(proof.confirmation, {
                        onSuccess: (result) => {
                            if (result.ok) onReturned()
                        },
                    })
            },
        },
    }
}
