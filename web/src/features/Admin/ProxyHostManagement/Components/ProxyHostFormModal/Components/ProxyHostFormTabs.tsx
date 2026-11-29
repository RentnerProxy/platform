import Tabs from '@/shared/Tabs/index.tsx'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { ProxyHostFormTabsProps } from '../Types/form-sections.types.ts'

const appTab = (installationId: string) => `app-${installationId}`

export default function ProxyHostFormTabs({
    activeTab,
    formId,
    tabs,
    invalidTabs,
    isPending,
    setActiveTab,
    apps,
    activeApp,
    selectApp,
}: ProxyHostFormTabsProps) {
    const { t } = useTranslationStore()
    const items = [
        ...tabs.map((tab) => ({
            id: tab,
            label: t(`admin.proxyHosts.form.tabs.${tab}`),
            invalid: invalidTabs.includes(tab),
        })),
        ...apps.map((app) => ({ id: appTab(app.installationId), label: app.name })),
    ]

    return (
        <Tabs
            idPrefix={formId}
            label={t('admin.proxyHosts.form.tabs.label')}
            items={items}
            value={activeApp ? appTab(activeApp) : activeTab}
            onChange={(id) => {
                const app = apps.find(({ installationId }) => appTab(installationId) === id)
                if (app) selectApp(app.installationId)
                else {
                    const tab = tabs.find((candidate) => candidate === id)
                    if (tab) setActiveTab(tab)
                }
            }}
            disabled={isPending}
            invalidLabel={t('admin.proxyHosts.form.tabs.hasErrors')}
        />
    )
}
