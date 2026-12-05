import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useId, useMemo, useState } from 'react'

import { APP_UI_ASSET_RENEWAL_MS, APP_UI_ASSET_RETRY_MS } from '@/config/app-ui.config.ts'
import { useAppUi } from '@/features/AppUi/AppUiProvider.tsx'
import type { AppUiResult, AppUiSummary } from '@/lib/AppUi/contract.ts'
import { APP_UI_DEV_PREFIX } from '@/lib/AppUi/paths.ts'
import { readAppUiDevPreviewStatusHandler } from '../middleware.ts'
import type {
    AppUiDevPreviewLogicResult,
    AppUiDevPreviewPageProps,
    AppUiDevPreviewStatus,
} from '../Types/app-ui-dev-preview.types.ts'
import { appUiDevPreviewResult, appUiDevPreviewSearch, listEntries } from '../validation.ts'

function unavailable(requestId: string): AppUiResult {
    return {
        ok: false,
        problem: {
            requestId,
            status: 503,
            code: 'unavailable',
            title: 'The dev server did not answer the operation.',
            type: 'urn:rentnerproxy:problem:unavailable',
        },
    }
}

/**
 * A locally built app UI in the platform's own frame view, as if it were installed. The settings
 * apply on demand, because the frame binds the app's routes, keys and bridge when it opens.
 */
export default function useAppUiDevPreviewLogic({
    search,
    onSearchChange,
}: AppUiDevPreviewPageProps): AppUiDevPreviewLogicResult {
    const ui = useAppUi()
    const previewId = useId()
    const [draft, setDraft] = useState(search)
    const [mount, setMount] = useState(1)
    const [ended, setEnded] = useState<string>()
    const [dialogOpen, setDialogOpen] = useState(false)
    const dialog = search.surface === 'dialog'
    // The frame binds the app's bridge, routes, dialogs and keys when it opens, so a change of the
    // committed settings, by Apply or by browser history, opens a new frame and resets the draft.
    // The route alone changes in place.
    const { route: _route, ...settings } = search
    const committed = JSON.stringify(settings)
    const [seen, setSeen] = useState(committed)
    if (seen !== committed) {
        setSeen(committed)
        setDraft(search)
        setEnded(undefined)
        setMount((current) => current + 1)
    }
    const statusQuery = useQuery({
        queryKey: ['app-ui-dev-preview', previewId, mount],
        queryFn: ({ client, queryKey }) =>
            readAppUiDevPreviewStatusHandler({
                data: {
                    documentPath:
                        client.getQueryData<AppUiDevPreviewStatus>(queryKey)?.documentPath ?? null,
                },
            }),
        staleTime: APP_UI_ASSET_RENEWAL_MS,
        refetchInterval: ({ state }) => {
            if (ended || (dialog && !dialogOpen) || !state.data?.documentPath) return false
            return state.status === 'error' ? APP_UI_ASSET_RETRY_MS : APP_UI_ASSET_RENEWAL_MS
        },
        refetchIntervalInBackground: true,
        gcTime: 0,
        placeholderData: keepPreviousData,
        retry: false,
    })
    const status = statusQuery.data
    const documentPath = !statusQuery.isPlaceholderData && status?.documentPath

    const app = useMemo<AppUiSummary>(
        () => ({
            appId: 'dev.preview',
            installationId: 'dev-preview',
            generation: 1,
            uiBridgeVersion: search.bridge,
            name: search.name,
            routes: listEntries(search.routes),
            dialogs: listEntries(search.dialogs),
            slots: [dialog ? 'proxyHostTab' : 'navigation'],
            events: [],
            // The summary carries the keys unique and in ASCII order, like the platform's.
            permissionKeys: listEntries(search.keys).toSorted(),
            hostColumns: [],
            hostActions: [],
            pages: [],
        }),
        [dialog, search.bridge, search.dialogs, search.keys, search.name, search.routes],
    )
    const route =
        search.route && app.routes.includes(search.route)
            ? search.route
            : (app.routes[0] ?? 'overview')
    const nonce = `dev-${mount}-${documentPath ? documentPath.split('/').at(-2) : ''}`
    const fragment = new URLSearchParams({ nonce, slot: dialog ? 'proxyHostTab' : 'navigation' })
    if (dialog && search.host) fragment.set('hostId', search.host)
    const restart = () => {
        setEnded(undefined)
        setMount((current) => current + 1)
    }

    return {
        state: {
            status,
            statusError: status === undefined && statusQuery.isError,
            draft,
            app,
            ended,
            dialogOpen,
            frame: documentPath
                ? {
                      app,
                      source: { nonce, url: `${documentPath}#${fragment.toString()}` },
                      route,
                      theme: ui?.theme ?? 'light',
                      onNavigate: (next) => onSearchChange({ ...search, route: next }),
                      onDisconnect: setEnded,
                      onApiRequest: async (
                          { requestId, operationId, idempotencyKey, payload },
                          signal,
                      ) => {
                          const response = await fetch(`${APP_UI_DEV_PREFIX}call`, {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                  requestId,
                                  operationId,
                                  idempotencyKey,
                                  payload,
                                  permissionKeys: app.permissionKeys,
                              }),
                              signal,
                          })
                          const result = appUiDevPreviewResult.safeParse(
                              await response.json().catch(() => null),
                          )
                          return result.success ? result.data : unavailable(requestId)
                      },
                      onDialog: (request, settle) => {
                          if (!ui) settle('cancelled')
                          else
                              ui.openDialog({
                                  appName: app.name,
                                  dialogId: request.dialogId,
                                  mount: nonce,
                                  settle,
                              })
                      },
                      onEnded: () => ui?.cancelDialog(nonce),
                  }
                : undefined,
        },
        setter: { setDraft },
        handler: {
            // The app keeps its own route; the rest of the settings fall back where malformed.
            handleApply: () => {
                const next = appUiDevPreviewSearch.parse({ ...draft, route: search.route })
                setDraft(next)
                onSearchChange(next)
                // Unchanged settings open no new frame by themselves, so Apply reloads it.
                const { route: _next, ...nextSettings } = next
                if (JSON.stringify(nextSettings) === committed) restart()
            },
            handleRetryStatus: () => {
                // A failed read shows as the query's error again.
                statusQuery.refetch().catch(() => undefined)
            },
            handleReload: restart,
            handleDialogOpenChange: (open) => {
                if (open) restart()
                setDialogOpen(open)
            },
        },
    }
}
