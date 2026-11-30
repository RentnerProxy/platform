// The host page of the remote UI browser fixture: the platform's own frame view and renderer, with
// translations and toasts, but without the inventory and server functions of the real shell. It
// lives outside the fixture package, so it bundles the platform's React and not the app's.
import { ToastProvider } from '@rentnerkev/toasts'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'

import { TOAST_PROVIDER_PROPS } from '@/config/toast.config.ts'
import { createAppFramePool, type AppFramePool } from '@/features/AppUi/appFramePool.ts'
import AppFramePoolHost from '@/features/AppUi/Components/AppFramePoolHost.tsx'
import AppDialogSurfaceModal from '@/features/AppUi/Components/AppDialogSurfaceModal.tsx'
import AppFrameView from '@/features/AppUi/Components/AppFrameView.tsx'
import PooledAppFrameView from '@/features/AppUi/Components/PooledAppFrameView.tsx'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import de from '@/lib/Language/Locales/de.json'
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
    routes: ['overview', 'dialog'],
    dialogs: [],
    slots: ['navigation'],
    events: [],
    permissionKeys: [],
    hostColumns: [],
    hostActions: [],
    pages: [],
}

function Host({ theme = 'light' }: { readonly theme?: 'light' | 'dark' }) {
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
                    theme={theme}
                    onNavigate={() => {}}
                    onDisconnect={setEnded}
                    onApiRequest={noOperations}
                    onDialog={(_, settle) => settle('cancelled')}
                />
            )}
        </main>
    )
}

declare global {
    interface Window {
        fixturePool?: AppFramePool
    }
}

const noOperations = async ({ requestId }: { requestId: string }) => ({
    ok: false as const,
    problem: {
        requestId,
        status: 404,
        code: 'notFound',
        title: 'The fixture has no operations',
        type: 'urn:rentnerproxy:problem:notFound',
    },
})
const pooledRequest = {
    app,
    sessionId: 'fixture-session',
    slot: 'navigation' as const,
    hostId: undefined,
    route: 'overview',
}

/** The frame pool: a frame opened ahead of its view, then shown, used and closed with it. */
function PoolHost() {
    const [pool] = useState(() => createAppFramePool())
    const [shown, setShown] = useState(false)
    useEffect(() => {
        window.fixturePool = pool
    }, [pool])
    return (
        <main data-pool={shown ? 'shown' : 'hidden'}>
            <button type="button" onClick={() => pool.prewarm(pooledRequest)}>
                Prepare app
            </button>
            <button type="button" onClick={() => setShown((current) => !current)}>
                {shown ? 'Hide app' : 'Show app'}
            </button>
            <AppFramePoolHost
                pool={pool}
                theme="light"
                openSource={async () => ({
                    ok: true,
                    src: `${APP_UI_PREFIX}${remoteFixtureToken}/index.html`,
                    frameToken: 'fixture',
                })}
                callApi={noOperations}
                openDialog={({ settle }) => settle('cancelled')}
                cancelDialog={() => {}}
                refresh={() => {}}
            />
            {shown ? (
                <PooledAppFrameView
                    pool={pool}
                    request={pooledRequest}
                    theme="light"
                    fill={false}
                    onNavigate={() => {}}
                    onRetry={() => {}}
                    onFrameRendering={() => {}}
                />
            ) : null}
        </main>
    )
}

function frameSource(nonce: string) {
    return { nonce, url: `${APP_UI_PREFIX}${remoteFixtureToken}/index.html#nonce=${nonce}` }
}

/** An app whose root is a dialog, drawn as the platform's own dialog with its keyboard rules. */
function DialogHost() {
    const [opened, setOpened] = useState(0)
    const [open, setOpen] = useState(false)
    return (
        <main data-mode="dialog">
            <button
                type="button"
                onClick={() => {
                    setOpened((count) => count + 1)
                    setOpen(true)
                }}
            >
                Open dialog
            </button>
            <AppDialogSurfaceModal
                open={open}
                onOpenChange={setOpen}
                title="Fixture"
                description="fixture.example.com"
            >
                {open ? (
                    <AppFrameView
                        key={opened}
                        app={app}
                        source={frameSource(`dialog-${opened}`)}
                        slot="proxyHostTab"
                        route="dialog"
                        fill
                        theme="light"
                        onNavigate={() => {}}
                        onDisconnect={() => setOpen(false)}
                        onApiRequest={noOperations}
                        onDialog={(_, settle) => settle('cancelled')}
                    />
                ) : null}
            </AppDialogSurfaceModal>
        </main>
    )
}

/** Two apps side by side: each keeps its own frame, bridge and tree. */
function PairHost() {
    return (
        <main data-mode="pair">
            {(['a', 'b'] as const).map((name) => (
                <section key={name} data-app={name}>
                    <AppFrameView
                        app={{ ...app, installationId: `remote-fixture-${name}` }}
                        source={frameSource(`pair-${name}`)}
                        slot="navigation"
                        route="overview"
                        fill={false}
                        theme="light"
                        onNavigate={() => {}}
                        onDisconnect={() => {}}
                        onApiRequest={noOperations}
                        onDialog={(_, settle) => settle('cancelled')}
                    />
                </section>
            ))}
        </main>
    )
}

const container = document.getElementById('host')
const mode = window.location.hash
const german = mode === '#dark-de'
if (container)
    createRoot(container).render(
        <AuthenticatedLanguageProvider
            bootstrap={
                german
                    ? { language: 'de', resources: { de: { translation: de } } }
                    : { language: 'en', resources: { en: { translation: en } } }
            }
        >
            <ToastProvider {...TOAST_PROVIDER_PROPS} locale={german ? 'de' : 'en'}>
                {mode === '#pool' ? (
                    <PoolHost />
                ) : mode === '#dialog' ? (
                    <DialogHost />
                ) : mode === '#pair' ? (
                    <PairHost />
                ) : (
                    <Host theme={german ? 'dark' : 'light'} />
                )}
            </ToastProvider>
        </AuthenticatedLanguageProvider>,
    )
