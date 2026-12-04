import useAsyncAction from '@/shared/Feedback/Hooks/useAsyncAction.ts'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import {
    QUICK_SEARCH_DEBOUNCE_MS,
    QUICK_SEARCH_LIMIT,
    QUICK_SEARCH_MAX_QUERY_LENGTH,
    QUICK_SEARCH_MIN_QUERY_LENGTH,
} from '@/config/quick-search.config.ts'
import {
    getQuickSearchNavigation,
    matchesQuickSearch,
    QUICK_SEARCH_CATEGORIES,
} from '@/lib/QuickSearch/quickSearchNavigation.ts'
import type { QuickSearchResult } from '@/lib/QuickSearch/Types/quick-search.types.ts'
import {
    canRunQuickSearchAction,
    getQuickSearchActions,
} from '@/lib/QuickSearch/quickSearchActions.ts'
import { useQuickActions } from '@/shared/QuickActions/Hooks/useQuickActions.ts'
import { useAppUi } from '@/features/AppUi/AppUiProvider.tsx'
import { appPageDefaultRoute, appPageRoute } from '@/lib/AppUi/page-access.ts'
import { nativeText } from '@/lib/AppUi/native-presentation.ts'
import { searchProxyHostsHandler } from '@/features/Admin/ProxyHostManagement/middleware.ts'
import { searchRedirectHostsHandler } from '@/features/Admin/RedirectHostManagement/middleware.ts'
import { searchCertificatesHandler } from '@/features/Admin/CertificateManagement/middleware.ts'
import { searchAccessPoliciesHandler } from '@/features/Admin/AccessPolicyManagement/middleware.ts'
import type { QuickSearchLogicResult, QuickSearchProps } from '../Types/quick-search.types.ts'
import useQuickSearchShortcuts from './useQuickSearchShortcuts.ts'

const searchHandlers = {
    proxyHosts: searchProxyHostsHandler,
    redirectHosts: searchRedirectHostsHandler,
    certificates: searchCertificatesHandler,
    accessPolicies: searchAccessPoliciesHandler,
}

/** Searches permitted resources and rechecks the active scope before accepting a selection. */
export default function useQuickSearchLogic({
    userId,
    permissions,
    roles = [],
    onNavigate,
}: QuickSearchProps): QuickSearchLogicResult {
    const runAction = useAsyncAction()
    const { t, locale } = useTranslationStore()
    const navigate = useNavigate()
    const actions = useQuickActions()
    const appUi = useAppUi()
    const handoff = useRef<{ result: QuickSearchResult; scope: string } | null>(null)
    const id = useId()
    const input = useRef<HTMLInputElement>(null)
    const [open, setOpen] = useState(false)
    const [query, setQuery] = useState('')
    const [debouncedQuery, setDebouncedQuery] = useState('')
    const [highlightedId, setHighlightedId] = useState<string | null>(null)
    const [openingScope, setOpeningScope] = useState<string | null>(null)
    const [unavailableScope, setUnavailableScope] = useState<string | null>(null)
    const attempt = useRef(0)
    const sessionId = appUi?.sessionId
    const scope = useMemo(
        () => JSON.stringify([userId, sessionId, permissions.toSorted(), roles.toSorted()]),
        [userId, sessionId, permissions, roles],
    )
    const selectionScope = useRef<string | null>(null)
    const isOpening = openingScope === scope
    const targetUnavailable = unavailableScope === scope
    const term = query.trim()
    const canSearch = open && term.length >= QUICK_SEARCH_MIN_QUERY_LENGTH
    const isDebouncing = term !== debouncedQuery

    useEffect(() => {
        if (!open || term === debouncedQuery) return
        const timer = window.setTimeout(() => setDebouncedQuery(term), QUICK_SEARCH_DEBOUNCE_MS)
        return () => window.clearTimeout(timer)
    }, [debouncedQuery, open, term])
    useLayoutEffect(() => {
        selectionScope.current = scope
        return () => {
            selectionScope.current = null
            attempt.current += 1
        }
    }, [scope])

    const queries = useQueries({
        queries: QUICK_SEARCH_CATEGORIES.map(({ category, permission }) => ({
            queryKey: ['quick-search', scope, category, debouncedQuery],
            queryFn: () => searchHandlers[category]({ data: { query: debouncedQuery } }),
            enabled: canSearch && !isDebouncing && permissions.includes(permission),
            staleTime: 0,
            gcTime: 0,
            retry: false,
        })),
    })
    const results: QuickSearchResult[] = [
        ...getQuickSearchActions(permissions, term, t),
        ...getQuickSearchNavigation(permissions, term, t, roles),
    ]
    const apps = appUi?.apps ?? []
    results.push(
        ...[
            ...apps
                .filter(
                    (app) =>
                        app.extensionCatalog === undefined &&
                        app.slots.includes('search') &&
                        matchesQuickSearch(term, app.name),
                )
                .map((app) => ({
                    id: `app:${app.installationId}`,
                    label: app.name,
                    detail: '',
                    category: 'apps' as const,
                    to: '/apps/$installationId/{-$routeId}' as const,
                    installationId: app.installationId,
                })),
            // Declared pages are found by their own title or by the app's name.
            ...apps.flatMap((app) =>
                app.extensionCatalog === undefined
                    ? []
                    : app.pages.flatMap((page) => {
                          const label = nativeText(page.title, locale)
                          if (!matchesQuickSearch(term, `${label} ${app.name}`)) return []
                          return [
                              {
                                  id: `app-page:${app.installationId}:${page.id}`,
                                  label,
                                  detail: label === app.name ? '' : app.name,
                                  category: 'apps' as const,
                                  to: '/apps/$installationId/{-$routeId}' as const,
                                  installationId: app.installationId,
                                  pageId: page.id,
                              },
                          ]
                      }),
            ),
        ].slice(0, QUICK_SEARCH_LIMIT),
    )
    let hasErrors = false
    let isLoading = canSearch && isDebouncing
    for (const [index, source] of QUICK_SEARCH_CATEGORIES.entries()) {
        const lookup = queries[index]!
        if (!canSearch || isDebouncing || !permissions.includes(source.permission)) continue
        isLoading ||= lookup.isFetching
        hasErrors ||= lookup.isError
        if (lookup.isError) continue
        for (const entity of (lookup.data ?? []).slice(0, QUICK_SEARCH_LIMIT)) {
            results.push({
                ...entity,
                id: `${source.category}:${entity.id}`,
                entityId: entity.id,
                category: source.category,
                to: source.to,
            })
        }
    }
    const active = results.find((result) => result.id === highlightedId) ?? results[0]
    const activeOptionId = active ? `${id}-${active.id}` : undefined
    const groups = (
        [
            'actions',
            'navigation',
            'settings',
            'apps',
            ...QUICK_SEARCH_CATEGORIES.map((item) => item.category),
        ] as const
    )
        .map((category) => ({
            category,
            label: category === 'apps' ? t('appUi.apps') : t(`quickSearch.categories.${category}`),
            results: results
                .filter((result) => result.category === category)
                .map((result) => Object.assign({ optionId: `${id}-${result.id}` }, result)),
        }))
        .filter((group) => group.results.length > 0)

    const changeOpen = useCallback((nextOpen: boolean) => {
        handoff.current = null
        attempt.current += 1
        setOpeningScope(null)
        setUnavailableScope(null)
        setOpen(nextOpen)
        if (!nextOpen) {
            setQuery('')
            setDebouncedQuery('')
            setHighlightedId(null)
        }
    }, [])
    /** Revalidates entity access and selection scope before navigation or action handoff. */
    const select = async (result: QuickSearchResult) => {
        if (isOpening) return
        const source = QUICK_SEARCH_CATEGORIES.find((item) => item.category === result.category)
        const selection = ++attempt.current
        setOpeningScope(scope)
        setUnavailableScope(null)
        try {
            if (result.actionId && !canRunQuickSearchAction(result.actionId, permissions))
                throw new Error('unavailable')
            if (result.entityId && source) {
                if (!permissions.includes(source.permission)) throw new Error('unavailable')
                const current = await searchHandlers[source.category]({
                    data: { query: term, id: result.entityId },
                })
                if (!current.some((entity) => entity.id === result.entityId))
                    throw new Error('unavailable')
            }
            if (attempt.current !== selection || selectionScope.current !== scope) return
            if (result.to === '/account') {
                await navigate({ to: '/account', search: { section: result.section } })
            } else if (result.to === '/apps/$installationId/{-$routeId}') {
                const current = await appUi?.refresh()
                const app = current?.find(
                    (candidate) => candidate.installationId === result.installationId,
                )
                // Re-check that the page, or the slot-only search entry, is still offered.
                const page = app?.pages.find((candidate) => candidate.id === result.pageId)
                const slot = result.pageId === undefined ? 'search' : undefined
                if (
                    !app ||
                    (result.pageId !== undefined && !page) ||
                    !appPageRoute(app, page?.route, slot)
                )
                    throw new Error('unavailable')
                if (attempt.current !== selection || selectionScope.current !== scope) return
                await navigate({
                    to: result.to,
                    params: {
                        installationId: app.installationId,
                        routeId:
                            page?.route === appPageDefaultRoute(app) ? undefined : page?.route,
                    },
                    search: slot ? { slot } : {},
                })
            } else {
                await navigate({ to: result.to })
            }
            if (attempt.current !== selection || selectionScope.current !== scope) return
            changeOpen(false)
            if (result.actionId) handoff.current = { result, scope }
            onNavigate?.()
        } catch {
            if (attempt.current === selection) {
                setUnavailableScope(scope)
                setOpeningScope(null)
                if (source)
                    runAction(() => queries[QUICK_SEARCH_CATEGORIES.indexOf(source)]?.refetch())
            }
        }
    }
    /** Moves the highlighted result cyclically when the list can accept keyboard movement. */
    const move = (direction: number) => {
        if (isOpening || results.length === 0) return
        const index = active ? results.indexOf(active) : 0
        setHighlightedId(results[(index + direction + results.length) % results.length]!.id)
    }
    const shortcuts = useQuickSearchShortcuts({
        open,
        onOpen: () => changeOpen(true),
        onMove: move,
        onSelect: () => {
            if (active) runAction(() => select(active))
        },
    })

    useEffect(() => {
        if (!open || !activeOptionId) return
        document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' })
    }, [open, activeOptionId])

    return {
        state: {
            open,
            query,
            inputId: `${id}-input`,
            listId: `${id}-results`,
            hintId: `${id}-hint`,
            shortcut: shortcuts.state.shortcut,
            groups,
            activeOptionId,
            isLoading,
            isOpening,
            hasErrors,
            hasResults: results.length > 0,
            needsQuery: term.length < QUICK_SEARCH_MIN_QUERY_LENGTH,
            targetUnavailable,
            limit: QUICK_SEARCH_LIMIT,
        },
        handler: {
            finishClose: () => {
                const pending = handoff.current
                handoff.current = null
                if (pending?.scope === selectionScope.current && pending?.result.actionId)
                    actions?.request(pending.result.actionId)
            },
            open: shortcuts.handler.open,
            inputKeyDown: shortcuts.handler.inputKeyDown,
            focusInput: (event) => {
                event.preventDefault()
                input.current?.focus()
            },
            setOpen: changeOpen,
            changeQuery: (value) => {
                attempt.current += 1
                setOpeningScope(null)
                setQuery(value.slice(0, QUICK_SEARCH_MAX_QUERY_LENGTH))
                setHighlightedId(null)
                setUnavailableScope(null)
            },
            highlight: setHighlightedId,
            select: (result) => {
                runAction(() => select(result))
            },
        },
        refs: { input },
    }
}
