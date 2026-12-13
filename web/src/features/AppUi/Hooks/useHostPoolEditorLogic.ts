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

export function useLoadHostPoolEditor(binding: HostPoolBinding, sessionId: string | undefined) {
    return useQuery({
        queryKey: ['app-host-pool', sessionId, binding],
        queryFn: async ({ signal }) => {
            const result = await loadHostPoolEditorHandler({ data: binding, signal })
            if (!result.ok) throw new Error(result.message)
            return result.data
        },
        enabled: Boolean(sessionId),
        retry: false,
        gcTime: 0,
        refetchOnWindowFocus: false,
    })
}

export default function useHostPoolEditorLogic(
    binding: HostPoolBinding,
    snapshot: HostPoolSnapshot,
    load: ReturnType<typeof useLoadHostPoolEditor>,
    onSaved: () => void,
) {
    const { t } = useTranslationStore()
    const client = useQueryClient()
    const [draft, setDraft] = useState(() => poolDraft(snapshot))
    const [validationError, setValidationError] = useState(false)
    const [reviewBase, setReviewBase] = useState(() => ({
        revision: snapshot.revision,
        observedRevision: snapshot.revision,
        errorUpdatedAt: load.errorUpdatedAt,
        stale: false,
        reloaded: false,
    }))
    if (
        snapshot.revision !== reviewBase.observedRevision ||
        load.errorUpdatedAt !== reviewBase.errorUpdatedAt
    ) {
        setReviewBase({
            ...reviewBase,
            observedRevision: snapshot.revision,
            errorUpdatedAt: load.errorUpdatedAt,
            stale:
                reviewBase.stale ||
                snapshot.revision !== reviewBase.revision ||
                load.isRefetchError,
        })
    }
    const preview = useMutation({
        mutationFn: async (input: HostPoolPreviewInput) => ({
            input,
            result: await previewHostPoolEditorHandler({ data: input }),
        }),
    })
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
    const actionError =
        (save.data?.ok === false && save.data.message) ||
        (preview.data?.result.ok === false && preview.data.result.message) ||
        ((preview.isError || save.isError) && 'appUi.saveFailed')
    const needsReload =
        Boolean(actionError) ||
        reviewBase.stale ||
        snapshot.revision !== reviewBase.revision ||
        load.isRefetchError
    const reviewed =
        !needsReload && preview.data?.result.ok
            ? { input: preview.data.input, ...preview.data.result.data }
            : undefined
    const busy = preview.isPending || save.isPending || load.isFetching
    const error =
        (load.isRefetchError && 'appUi.unavailable') ||
        actionError ||
        (needsReload && 'admin.proxyHosts.config.errors.configuration_conflict') ||
        (validationError && 'admin.proxyHosts.errors.invalid_input')

    return {
        state: {
            draft,
            reviewed,
            busy,
            error,
            needsReload,
            current: reviewBase.reloaded && !needsReload ? snapshot : undefined,
        },
        handler: {
            updateDraft(next: Draft) {
                setValidationError(false)
                setDraft(next)
            },
            async reloadCurrent() {
                if (busy) return
                const refreshed = await load.refetch()
                if (!refreshed.isSuccess) return
                preview.reset()
                save.reset()
                setValidationError(false)
                setReviewBase({
                    revision: refreshed.data.revision,
                    observedRevision: refreshed.data.revision,
                    errorUpdatedAt: refreshed.errorUpdatedAt,
                    stale: false,
                    reloaded: true,
                })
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
                if (busy || reviewed || needsReload) return
                const input = hostPoolEditorPreview.safeParse({
                    ...binding,
                    revision: reviewBase.revision,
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
