import { createFileRoute, notFound } from '@tanstack/react-router'

import AppUiDevPreviewPage from '@/features/AppUiDevPreview/index.tsx'
import { appUiDevPreviewSearch } from '@/features/AppUiDevPreview/validation.ts'
import { requireOwnerRoute } from '@/features/Auth/route-guards.ts'

export const Route = createFileRoute('/_authenticated/dev/app-ui')({
    beforeLoad: (options) => {
        // The preview exists only on the dev server; a production build has no such page.
        if (!import.meta.env.DEV) throw notFound()
        requireOwnerRoute(options)
    },
    validateSearch: (search: Record<string, unknown>) => appUiDevPreviewSearch.parse(search),
    component: AppUiDevPreviewRoute,
})

function AppUiDevPreviewRoute() {
    const search = Route.useSearch()
    const navigate = Route.useNavigate()

    return (
        <AppUiDevPreviewPage
            search={search}
            onSearchChange={(next) => {
                void navigate({ search: next, resetScroll: false }).catch(() => {})
            }}
        />
    )
}
