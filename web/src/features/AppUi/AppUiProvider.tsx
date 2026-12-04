import { useQuery } from '@tanstack/react-query'
import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react'

import type { AuthenticatedUser } from '@/lib/Auth/Types/auth.types.ts'
import type { AppUiSlot, AppUiSummary } from '@/lib/AppUi/contract.ts'
import type { UserThemeMode } from '@/config/Types/theme-config.types.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { Modal } from '@/shared/Modal/index.tsx'
import { ModalActionButton, ModalCancelButton } from '@/shared/Modal/Components/ModalActions.tsx'
import { createAppFramePool, type AppFramePool } from './appFramePool.ts'
import AppFramePoolHost, { type AppFrameTransport } from './Components/AppFramePoolHost.tsx'
import { callAppUi } from '@/lib/AppUi/client.ts'
import { renewAppUiAssets } from './appUiAssetLease.ts'
import { listAppUisHandler, openAppUiHandler } from './middleware.ts'

/** The platform's frame grants and operation gateway for pooled app frames. */
const platformTransport: AppFrameTransport = {
    openSource: ({ app, sessionId }, signal) =>
        openAppUiHandler({
            data: { installationId: app.installationId, generation: app.generation, sessionId },
            signal,
        }),
    callApi: (data, signal) => callAppUi({ data, signal }),
    renewAssets: renewAppUiAssets,
}

type DialogOutcome = 'confirmed' | 'cancelled'

type AppDialog = {
    appName: string
    dialogId: string
    mount: string
    settle: (outcome: DialogOutcome) => void
}

type AppUiContext = {
    apps: AppUiSummary[]
    isPending: boolean
    isRefreshing: boolean
    sessionId: string | null
    theme: UserThemeMode
    refresh: () => Promise<AppUiSummary[]>
    openDialog: (dialog: AppDialog) => void
    cancelDialog: (mount: string) => void
    /** App frames opened ahead of a click and the frames dialogs show. */
    framePool: AppFramePool
}

const appUiContext = createContext<AppUiContext | null>(null)

export function useAppUi() {
    return useContext(appUiContext)
}

export function useAppUiSlot(slot: AppUiSlot) {
    return useAppUi()?.apps.filter((app) => app.slots.includes(slot)) ?? []
}

export default function AppUiProvider({
    children,
    user,
    sessionId,
    theme,
    active,
}: {
    children: ReactNode
    user: AuthenticatedUser
    sessionId: string | null
    theme: UserThemeMode
    active: boolean
}) {
    const { t } = useTranslationStore()
    const enabled =
        active && sessionId !== null && user.permissions.includes(PERMISSIONS.APP_ACCESS)
    const inventory = useQuery({
        queryKey: [
            'app-ui',
            user.id,
            sessionId,
            user.roles.toSorted(),
            user.permissions.toSorted(),
        ],
        queryFn: ({ signal }) =>
            sessionId ? listAppUisHandler({ data: { sessionId }, signal }) : [],
        enabled,
        retry: false,
        staleTime: 0,
        refetchOnWindowFocus: true,
        refetchInterval: 30_000,
    })
    const busy = useRef<AppDialog | null>(null)
    const [dialog, setDialog] = useState<AppDialog | null>(null)
    const [framePool] = useState(createAppFramePool)
    // A frame belongs to its session through its key; all of them close with the provider, and
    // when the app UI turns off, for example during maintenance, as their documents go too.
    useEffect(() => () => framePool.closeAll(), [framePool])
    useEffect(() => {
        if (!enabled) framePool.closeAll()
    }, [enabled, framePool])

    const settle = useCallback((outcome: DialogOutcome) => {
        const current = busy.current
        busy.current = null
        setDialog(null)
        current?.settle(outcome)
    }, [])
    const { data, isError, isFetching, isPending, refetch } = inventory
    useLayoutEffect(() => {
        if (enabled) framePool.prune(sessionId, isError ? [] : (data ?? []))
    }, [data, enabled, framePool, isError, sessionId])
    const refreshInventory = useCallback(() => {
        if (enabled) void refetch().catch(() => undefined)
    }, [enabled, refetch])
    const context = useMemo<AppUiContext>(
        () => ({
            apps: enabled && !isError ? (data ?? []) : [],
            isPending: enabled && isPending,
            isRefreshing: enabled && isFetching,
            sessionId,
            theme,
            refresh: async () => {
                if (!enabled) return []
                const current = await refetch()
                return current.isSuccess ? current.data : []
            },
            openDialog: (request) => {
                if (busy.current) {
                    request.settle('cancelled')
                    return
                }
                busy.current = request
                setDialog(request)
            },
            cancelDialog: (mount) => {
                if (busy.current?.mount === mount) settle('cancelled')
            },
            framePool,
        }),
        [
            data,
            enabled,
            framePool,
            isError,
            isFetching,
            isPending,
            refetch,
            sessionId,
            settle,
            theme,
        ],
    )

    return (
        <appUiContext.Provider value={context}>
            {children}
            {enabled ? (
                <AppFramePoolHost
                    pool={framePool}
                    {...platformTransport}
                    theme={theme}
                    openDialog={context.openDialog}
                    cancelDialog={context.cancelDialog}
                    refresh={refreshInventory}
                />
            ) : null}
            <Modal
                open={dialog !== null}
                onOpenChange={(open) => {
                    if (!open) settle('cancelled')
                }}
                title={t('appUi.confirmTitle')}
                description={
                    dialog
                        ? t('appUi.confirmDescription', {
                              name: dialog.appName,
                              dialog: dialog.dialogId,
                          })
                        : ''
                }
                size="sm"
                footer={
                    <>
                        <ModalCancelButton onClick={() => settle('cancelled')} />
                        <ModalActionButton onClick={() => settle('confirmed')}>
                            {t('common.confirm')}
                        </ModalActionButton>
                    </>
                }
            />
        </appUiContext.Provider>
    )
}
