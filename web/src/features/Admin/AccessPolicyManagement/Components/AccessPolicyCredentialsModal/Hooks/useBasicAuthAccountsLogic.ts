import type { BasicAuthAccountsLogicResult } from '../Types/logic.types.ts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'

import { toast } from '@rentnerkev/toasts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { accessPolicyManagementQueryKeys } from '@/lib/Admin/AccessPolicyManagement/accessPolicyManagementCache.ts'
import { MAX_BASIC_AUTH_ACCOUNTS_PER_POLICY } from '@/config/access-policies.config.ts'
import { deleteBasicAuthAccountHandler, getBasicAuthAccountsHandler } from '../../../middleware.ts'
import type {
    BasicAuthAccount,
    BasicAuthAccountsModalProps,
    BasicAuthActionResult,
} from '../../../Types/basic-auth.types.ts'

const EMPTY_ACCOUNTS: BasicAuthAccount[] = []

export default function useBasicAuthAccountsLogic({
    canUpdate,
    onAccountsChange,
    onOpenChange,
    open,
    policy,
}: BasicAuthAccountsModalProps): BasicAuthAccountsLogicResult {
    const { t } = useTranslationStore()
    const queryClient = useQueryClient()
    const [showForm, setShowForm] = useState(false)
    const [formAccount, setFormAccount] = useState<BasicAuthAccount | null>(null)
    const [deleteTarget, setDeleteTarget] = useState<BasicAuthAccount | null>(null)
    const queryKey = accessPolicyManagementQueryKeys.basicAuthAccounts(policy.id)

    const accountsQuery = useQuery({
        queryKey,
        queryFn: () =>
            getBasicAuthAccountsHandler({
                data: { accessPolicyId: policy.id },
            }),
        enabled: open,
        retry: false,
    })

    const invalidateAccounts = useCallback(async () => {
        await queryClient.invalidateQueries({ queryKey, exact: true })
        await onAccountsChange()
    }, [onAccountsChange, queryClient, queryKey])

    const deleteMutation = useMutation({
        gcTime: 0,
        mutationFn: async (account: BasicAuthAccount): Promise<BasicAuthActionResult> =>
            deleteBasicAuthAccountHandler({
                data: {
                    accessPolicyId: policy.id,
                    accountId: account.id,
                },
            }),
        onSuccess: async (result) => {
            if (!result.success) {
                toast.error(t(result.message), { title: t('toast.titles.error') })
                return
            }
            await invalidateAccounts()
            if (result.runtimeStatus === 'pending') {
                toast.warning(t('admin.accessPolicies.basicAuth.messages.savedPending'), {
                    title: t('toast.titles.warning'),
                })
            } else {
                toast.success(t(result.message), { title: t('toast.titles.success') })
            }
            setDeleteTarget(null)
        },
        onError: () =>
            toast.error(t('admin.accessPolicies.basicAuth.errors.deleteFailed'), {
                title: t('toast.titles.error'),
            }),
    })

    // A mutation result is a new object on every render, but its functions keep their identity,
    // so the callbacks below keep theirs and the table does not rebuild its row actions.
    const { reset: resetDelete, mutateAsync: deleteAccount } = deleteMutation
    const openCreate = useCallback(() => {
        if (!canUpdate || (accountsQuery.data?.length ?? 0) >= MAX_BASIC_AUTH_ACCOUNTS_PER_POLICY)
            return
        resetDelete()
        setFormAccount(null)
        setShowForm(true)
    }, [accountsQuery.data?.length, canUpdate, resetDelete])

    const openEdit = useCallback(
        (account: BasicAuthAccount) => {
            if (!canUpdate) return
            resetDelete()
            setFormAccount(account)
            setShowForm(true)
        },
        [canUpdate, resetDelete],
    )

    const setFormOpen = useCallback((nextOpen: boolean) => {
        setShowForm(nextOpen)
        if (!nextOpen) setFormAccount(null)
    }, [])

    const openDelete = useCallback(
        (account: BasicAuthAccount) => {
            if (!canUpdate) return
            setShowForm(false)
            setFormAccount(null)
            resetDelete()
            setDeleteTarget(account)
        },
        [canUpdate, resetDelete],
    )

    const setDeleteOpen = useCallback(
        (nextOpen: boolean) => {
            if (!nextOpen) {
                resetDelete()
                setDeleteTarget(null)
            }
        },
        [resetDelete],
    )

    const confirmDelete = useCallback(async () => {
        if (deleteTarget) await deleteAccount(deleteTarget).catch(() => undefined)
    }, [deleteAccount, deleteTarget])

    const handleFormSuccess = useCallback(async () => {
        setShowForm(false)
        setFormAccount(null)
        await invalidateAccounts()
    }, [invalidateAccounts])

    const handleOpenChange = useCallback(
        (nextOpen: boolean) => {
            if (!nextOpen) {
                setShowForm(false)
                setFormAccount(null)
                setDeleteTarget(null)
                resetDelete()
            }
            onOpenChange(nextOpen)
        },
        [resetDelete, onOpenChange],
    )

    return {
        state: {
            accountLimitReached:
                (accountsQuery.data ?? EMPTY_ACCOUNTS).length >= MAX_BASIC_AUTH_ACCOUNTS_PER_POLICY,
            accounts: accountsQuery.data ?? EMPTY_ACCOUNTS,
            deleteTarget,
            formAccount,
            isDeleting: deleteMutation.isPending,
            isError: accountsQuery.isError,
            isLoading: accountsQuery.isPending,
            isMutating: deleteMutation.isPending,
            showForm,
        },
        handler: {
            confirmDelete,
            handleFormSuccess,
            handleOpenChange,
            openCreate,
            openDelete,
            openEdit,
            setDeleteOpen,
            setFormOpen,
        },
    }
}
