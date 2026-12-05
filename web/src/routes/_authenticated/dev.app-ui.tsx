import { createFileRoute, lazyRouteComponent, notFound } from '@tanstack/react-router'

import { appUiDevPreviewSearch } from '@/features/AppUiDevPreview/validation.ts'
import { requireOwnerRoute } from '@/features/Auth/route-guards.ts'

const AppUiDevPreviewPage =
    typeof RENTNERPROXY_APP_UI_DEV_PREVIEW !== 'undefined' && RENTNERPROXY_APP_UI_DEV_PREVIEW
        ? lazyRouteComponent(() => import('@/features/AppUiDevPreview/index.tsx'))
        : undefined

export const Route = createFileRoute('/_authenticated/dev/app-ui')({
    beforeLoad: (options) => {
        // The preview exists only on the dev server; a production build has no such page.
        if (
            typeof RENTNERPROXY_APP_UI_DEV_PREVIEW === 'undefined' ||
            !RENTNERPROXY_APP_UI_DEV_PREVIEW
        )
            throw notFound()
        requireOwnerRoute(options)
    },
    validateSearch: (search: Record<string, unknown>) => appUiDevPreviewSearch.parse(search),
    component: AppUiDevPreviewRoute,
})

function AppUiDevPreviewRoute() {
    const search = Route.useSearch()
    const navigate = Route.useNavigate()
    if (!AppUiDevPreviewPage) throw notFound()

    return (
        <AppUiDevPreviewPage
            search={search}
            onSearchChange={(next) => {
                void navigate({ search: next, resetScroll: false }).catch(() => {})
            }}
        />
    )
}
