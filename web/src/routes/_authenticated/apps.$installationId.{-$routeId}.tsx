import { createFileRoute } from '@tanstack/react-router'

import { PERMISSIONS } from '@/config/permissions.config.ts'
import DockerDiscoveryPage from '@/features/Admin/DockerDiscovery/index.tsx'
import { createDiscoveryApi } from '@/features/Admin/DockerDiscovery/discovery-api.ts'
import AppUiFrame from '@/features/AppUi/AppUiFrame.tsx'
import { useAppUi } from '@/features/AppUi/AppUiProvider.tsx'
import AppPage from '@/features/AppUi/Components/AppPage.tsx'
import NativeAppUi from '@/features/AppUi/NativeAppUi.tsx'
import { requirePermissionRoute } from '@/features/Auth/route-guards.ts'
import { appPageRoute } from '@/lib/AppUi/page-access.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'

export const Route = createFileRoute('/_authenticated/apps/$installationId/{-$routeId}')({
    beforeLoad: requirePermissionRoute(PERMISSIONS.APP_ACCESS),
    validateSearch: (search): { slot?: 'search' } =>
        search.slot === 'search' ? { slot: 'search' } : {},
    component: ApplicationRoute,
})

function ApplicationRoute() {
    const inventory = useAppUi()
    const { t } = useTranslationStore()
    const { user } = Route.useRouteContext()
    const { installationId, routeId } = Route.useParams()
    const search = Route.useSearch()
    const navigate = Route.useNavigate()
    const app = inventory?.apps.find((candidate) => candidate.installationId === installationId)

    if (inventory?.isPending || (!app && inventory?.isRefreshing))
        return <output>{t('appUi.loading')}</output>
    if (!app) return <output>{t('appUi.unavailable')}</output>

    const page = appPageRoute(app, routeId, search.slot)
    if (!page) return <output>{t('appUi.unavailable')}</output>
    const { route: activeRoute, slot } = page
    const openRoute = (route: string) => {
        if (route === activeRoute || !appPageRoute(app, route, search.slot)) return
        void navigate({
            to: '/apps/$installationId/{-$routeId}',
            params: { installationId, routeId: route },
            search,
            resetScroll: false,
        }).catch(() => {})
    }

    if (page.platformView === 'docker-discovery') {
        return (
            <DockerDiscoveryPage
                key={JSON.stringify([
                    app.installationId,
                    app.generation,
                    user.id,
                    user.permissions,
                ])}
                permissions={user.permissions}
                api={createDiscoveryApi(
                    { installationId, generation: app.generation, route: activeRoute },
                    inventory?.sessionId,
                )}
            />
        )
    }
    if (app.native) return <NativeAppUi app={app} route={activeRoute} onNavigate={openRoute} />

    return (
        <AppPage title={app.name}>
            <AppUiFrame app={app} slot={slot} route={activeRoute} onNavigate={openRoute} />
        </AppPage>
    )
}
