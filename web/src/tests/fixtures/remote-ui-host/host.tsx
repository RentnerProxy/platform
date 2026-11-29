// The host page of the remote UI browser fixture: the platform's own frame view and renderer, with
// translations and toasts, but without the inventory and server functions of the real shell. It
// lives outside the fixture package, so it bundles the platform's React and not the app's.
import { ToastProvider } from '@rentnerkev/toasts'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'

import { TOAST_PROVIDER_PROPS } from '@/config/toast.config.ts'
import AppFrameView from '@/features/AppUi/Components/AppFrameView.tsx'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import en from '@/lib/Language/Locales/en.json'
import { APP_UI_PREFIX } from '@/lib/AppUi/paths.ts'
import { AuthenticatedLanguageProvider } from '@/shared/Language/Hooks/useTranslationStore.ts'
import { remoteFixtureToken } from './fixture.ts'

const app: AppUiSummary = {
    appId: 'fixture.remote',
    installationId: 'remote-fixture',
    generation: 1,
    uiBridgeVersion: '1.3.0',
    name: 'Remote fixture',
    routes: ['overview'],
    dialogs: [],
    slots: ['navigation'],
    events: [],
    permissionKeys: [],
    hostColumns: [],
    hostActions: [],
    pages: [],
}

function Host() {
    const [mount, setMount] = useState(1)
    const [ended, setEnded] = useState<string>()
    const nonce = `fixture-${mount}`
    return (
        <main data-mount={mount}>
            <button
                type="button"
                onClick={() => {
                    setEnded(undefined)
                    setMount((current) => current + 1)
                }}
            >
                Replace app
            </button>
            {ended ? (
                <output id="ended">{ended}</output>
            ) : (
                <AppFrameView
                    key={mount}
                    app={app}
                    source={{
                        nonce,
                        url: `${APP_UI_PREFIX}${remoteFixtureToken}/index.html#nonce=${nonce}`,
                    }}
                    slot="navigation"
                    route="overview"
                    fill={false}
                    theme="light"
                    onNavigate={() => {}}
                    onDisconnect={setEnded}
                    onApiRequest={async ({ requestId }) => ({
                        ok: false,
                        problem: {
                            requestId,
                            status: 404,
                            code: 'notFound',
                            title: 'The fixture has no operations',
                            type: 'urn:rentnerproxy:problem:notFound',
                        },
                    })}
                    onDialog={(_, settle) => settle('cancelled')}
                />
            )}
        </main>
    )
}

const container = document.getElementById('host')
if (container)
    createRoot(container).render(
        <AuthenticatedLanguageProvider
            bootstrap={{ language: 'en', resources: { en: { translation: en } } }}
        >
            <ToastProvider {...TOAST_PROVIDER_PROPS} locale="en">
                <Host />
            </ToastProvider>
        </AuthenticatedLanguageProvider>,
    )
