import { toast } from '@rentnerkev/toasts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { MAX_PROXY_UPSTREAM_MEMBERS } from '@/config/upstream-pools.config.ts'
import { invalidateProxyHostManagementCache } from '@/lib/Admin/ProxyHostManagement/proxyHostManagementCache.ts'
import {
    hostPoolEditorPreview,
    type HostPoolBinding,
    type HostPoolPreviewInput,
    type HostPoolSnapshot,
    type HostPoolSaveInput,
    type HostPoolValues,
} from '@/lib/AppUi/host-pool-editor.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { useAppUi } from '../AppUiProvider.tsx'
import {
    loadHostPoolEditorHandler,
    previewHostPoolEditorHandler,
    saveHostPoolEditorHandler,
} from '../HostPoolEditor/middleware.ts'

type Member = { key: string; host: string; port: string }
type Draft = { policy: HostPoolValues['policy']; members: Member[] }

function newMember(host = '', port = '') {
    return { key: crypto.randomUUID(), host, port }
}

function poolDraft(snapshot: HostPoolSnapshot): Draft {
    return {
        policy: snapshot.pool?.policy ?? 'round_robin',
        members: (snapshot.pool?.members ?? [snapshot.primary]).map(({ host, port }) =>
            newMember(host, String(port)),
        ),
    }
}

export function useLoadHostPoolEditor(binding: HostPoolBinding) {
    const sessionId = useAppUi()?.sessionId
    return useQuery({
        queryKey: ['app-host-pool', sessionId, binding],
        queryFn: ({ signal }) => loadHostPoolEditorHandler({ data: binding, signal }),
        enabled: Boolean(sessionId),
        retry: false,
        gcTime: 0,
        refetchOnWindowFocus: false,
    })
}

export default function useHostPoolEditorLogic(
    binding: HostPoolBinding,
    snapshot: HostPoolSnapshot,
    onSaved: () => void,
) {
    const { t } = useTranslationStore()
    const client = useQueryClient()
    const [draft, setDraft] = useState(() => poolDraft(snapshot))
    const [validationError, setValidationError] = useState(false)
    const preview = useMutation({
        mutationFn: async (input: HostPoolPreviewInput) => ({
            input,
            result: await previewHostPoolEditorHandler({ data: input }),
        }),
    })
    const reviewed = preview.data?.result.ok
        ? { input: preview.data.input, ...preview.data.result.data }
        : undefined
    const save = useMutation({
        mutationFn: (data: HostPoolSaveInput) => saveHostPoolEditorHandler({ data }),
        onSuccess: async (result) => {
            if (!result.ok) return
            toast.success(
                t(
                    result.data === 'pending'
                        ? 'admin.proxyHosts.runtime.savedPending'
                        : 'admin.proxyHosts.messages.updated',
                ),
                { title: t('toast.titles.success') },
            )
            await invalidateProxyHostManagementCache(client)
        },
    })
    const busy = preview.isPending || save.isPending
    const error =
        (save.data?.ok === false && save.data.message) ||
        (preview.data?.result.ok === false && preview.data.result.message) ||
        (validationError && 'admin.proxyHosts.errors.invalid_input') ||
        ((preview.isError || save.isError) && 'appUi.saveFailed')

    return {
        state: { draft, reviewed, busy, error },
        handler: {
            updateDraft(next: Draft) {
                preview.reset()
                setValidationError(false)
                setDraft(next)
            },
            addMember() {
                setDraft((current) => ({ ...current, members: [...current.members, newMember()] }))
            },
            moveMember(index: number, direction: -1 | 1) {
                setDraft((current) => {
                    const members = [...current.members]
                    const to = index + direction
                    const member = members[index]
                    const adjacent = members[to]
                    if (!member || !adjacent) return current
                    members[index] = adjacent
                    members[to] = member
                    return { ...current, members }
                })
            },
            deleteMember(index: number) {
                setDraft((current) => ({
                    ...current,
                    members: current.members.filter((_, position) => position !== index),
                }))
            },
            review() {
                if (busy || reviewed) return
                const input = hostPoolEditorPreview.safeParse({
                    ...binding,
                    revision: snapshot.revision,
                    policy: draft.policy,
                    members: draft.members.map(({ host, port }) => ({
                        host,
                        port: /^\d{1,5}$/u.test(port) ? Number(port) : 0,
                    })),
                })
                setValidationError(!input.success)
                if (input.success) preview.mutate(input.data)
            },
            returnToEdit() {
                save.reset()
                preview.reset()
            },
            confirm() {
                if (!reviewed || busy) return
                save.mutate(
                    {
                        ...reviewed.input,
                        takeOwnership: reviewed.takesOwnership,
                        confirmation: reviewed.confirmation,
                    },
                    {
                        onSuccess: (result) => {
                            if (result.ok) onSaved()
                        },
                    },
                )
            },
        },
        maxMembers: MAX_PROXY_UPSTREAM_MEMBERS,
    }
}
