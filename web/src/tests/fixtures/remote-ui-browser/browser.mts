// Runs a React app built with @rentnerproxy/app-ui in the real sandboxed frame and checks, in
// Chromium, that the platform draws its tree with its own components over the real bridge.
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { chromium, expect } from '@playwright/test'

import { appUiAssetPolicy, appUiAssetType } from '../../../lib/AppUi/asset-policy.ts'
import { APP_UI_PREFIX } from '../../../lib/AppUi/paths.ts'
import { getAdminUiSecurityHeaders } from '../../../server/security-headers.ts'
import { remoteFixtureToken } from '../remote-ui-host/fixture.ts'

const timeout = 5_000
const appAssets = new Set(['index.html', 'app.js'])
const hostDocument = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Remote UI browser fixture</title><script defer src="/host.js"></script></head>
<body><div id="host"></div></body></html>`
const production = { 'process.env.NODE_ENV': '"production"' }

declare global {
    interface Window {
        fixtureSession?: {
            port: MessagePort
            installId: string
            installationGeneration: number
            generation: number
        }
    }
}

/** Runs in every frame: keeps the session port the platform hands the app, for hostile tests. */
function observeSession() {
    if (window.parent === window) return
    const BrowserMessageChannel = globalThis.MessageChannel
    globalThis.MessageChannel = class extends BrowserMessageChannel {
        constructor() {
            super()
            this.port1.addEventListener('message', ({ data, ports }: MessageEvent<unknown>) => {
                const [port] = ports
                if (
                    !port ||
                    !data ||
                    typeof data !== 'object' ||
                    !('type' in data) ||
                    data.type !== 'runtime:bootstrap' ||
                    !('installId' in data) ||
                    typeof data.installId !== 'string' ||
                    !('installationGeneration' in data) ||
                    typeof data.installationGeneration !== 'number' ||
                    !('generation' in data) ||
                    typeof data.generation !== 'number'
                )
                    return
                const { installId, installationGeneration, generation } = data
                window.fixtureSession = { port, installId, installationGeneration, generation }
            })
        }
    }
}

// The host lives outside this package so it bundles the platform's own React, not this one's.
async function build(entry: string) {
    const output = await Bun.build({
        entrypoints: [join(import.meta.dir, entry)],
        target: 'browser',
        format: 'iife',
        minify: true,
        define: production,
    })
    const [bundle] = output.outputs
    if (!output.success || !bundle) throw new AggregateError(output.logs, `${entry} did not build`)
    return bundle
}

function serve(appDirectory: string, host: Blob) {
    const assetPrefix = APP_UI_PREFIX + remoteFixtureToken + '/'
    return Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request, listener) {
            const { pathname, search } = new URL(request.url)
            const origin = listener.url.origin
            if (search || request.method !== 'GET') return new Response(null, { status: 404 })
            if (pathname === '/')
                return new Response(hostDocument, {
                    headers: {
                        ...getAdminUiSecurityHeaders('http', undefined, origin),
                        'Content-Type': 'text/html; charset=utf-8',
                    },
                })
            if (pathname === '/host.js')
                return new Response(host, {
                    headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
                })
            if (!pathname.startsWith(assetPrefix)) return new Response(null, { status: 404 })
            const filename = pathname.slice(assetPrefix.length)
            if (!appAssets.has(filename)) return new Response(null, { status: 404 })
            const document = filename === 'index.html'
            const mime = appUiAssetType(request, filename, document)
            if (!mime) return new Response(null, { status: 403 })
            return new Response(Bun.file(join(appDirectory, filename)), {
                headers: {
                    'Content-Type': mime,
                    'Content-Security-Policy': appUiAssetPolicy(origin, remoteFixtureToken),
                    'Cache-Control': 'private, no-store',
                    'X-Content-Type-Options': 'nosniff',
                    'Referrer-Policy': 'no-referrer',
                    ...(!document && { 'Access-Control-Allow-Origin': 'null' }),
                },
            })
        },
    })
}

const [report] = Bun.argv.slice(2)
if (!report || !isAbsolute(report)) throw new Error('Usage: browser.mts <absolute-report-path>')

const appDirectory = await mkdtemp(join(tmpdir(), 'remote-ui-app-'))
await Bun.write(join(appDirectory, 'app.js'), await build('app/app.mts'))
await copyFile(join(import.meta.dir, 'app', 'index.html'), join(appDirectory, 'index.html'))
const server = serve(appDirectory, await build('../remote-ui-host/host.tsx'))
const origin = server.url.origin

try {
    const browser = await chromium.launch({ timeout: 15_000 })
    try {
        const context = await browser.newContext({ serviceWorkers: 'block' })
        context.setDefaultTimeout(timeout)
        await context.route('**/*', (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        )
        await context.addInitScript(observeSession)
        const page = await context.newPage()
        const errors: string[] = []
        page.on('pageerror', (error) => errors.push(error.message))
        await page.goto(origin)

        // The platform draws the app's tree in its own page; the frame stays hidden and sandboxed.
        await expect(page.getByRole('heading', { name: 'Remote fixture' })).toBeVisible()
        const frame = page.locator('iframe')
        await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
        await expect(frame).toBeHidden()
        await expect(frame).toHaveAttribute('tabindex', '-1')
        assert.equal(
            await page
                .frameLocator('iframe')
                .locator('html')
                .evaluate(() => self.origin),
            'null',
        )
        await expect(page.getByText(/^Locale en-/)).toBeVisible()

        // A press reaches the app, which updates its badge and asks for a toast.
        await page.getByRole('button', { name: 'Check now' }).click()
        await expect(page.getByText('Checks 1')).toBeVisible()
        await expect(page.getByText('Checked')).toBeVisible()

        // Tabs switch in the platform; the form draft stays there until the app saves it.
        await page.getByRole('tab', { name: 'Settings' }).click()
        const interval = page.getByRole('spinbutton', { name: 'Interval' })
        await expect(interval).toHaveValue('60')
        await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()
        await interval.fill('120')
        await expect(page.getByText('Unsaved changes')).toBeVisible()
        await page.getByRole('button', { name: 'Save' }).click()
        await expect(page.getByText('Saved interval 120')).toBeVisible()
        await expect(page.getByText('Unsaved changes')).toBeHidden()

        // Keyboard focus moves through the drawn controls and never enters the hidden frame.
        await page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        })
        const focused: string[] = []
        for (let press = 0; press < 12; press += 1) {
            // oxlint-disable-next-line no-await-in-loop -- Each press depends on the previous focus.
            await page.keyboard.press('Tab')
            // oxlint-disable-next-line no-await-in-loop -- The focus is read after each press.
            focused.push(await page.evaluate(() => document.activeElement?.tagName ?? ''))
        }
        assert.ok(focused.includes('BUTTON'), focused.join(','))
        assert.ok(!focused.includes('IFRAME'), focused.join(','))

        // A batch the catalog rejects, sent past the SDK's own checks, retires the frame.
        await page
            .frameLocator('iframe')
            .locator('html')
            .evaluate(() => {
                const session = window.fixtureSession
                if (!session) throw new Error('Missing fixture session port')
                const { port, ...binding } = session
                port.postMessage(
                    {
                        type: 'remote:mutate',
                        ...binding,
                        records: [
                            [
                                0,
                                '~',
                                { id: '999999', type: 1, element: 'ui-iframe', children: [] },
                                0,
                            ],
                        ],
                    },
                    [],
                )
            })
        await expect(page.locator('#ended')).toHaveText('disconnected')
        await expect(page.locator('iframe')).toHaveCount(0)
        await expect(page.getByRole('heading', { name: 'Remote fixture' })).toBeHidden()

        // A new frame document connects with a new session and draws its tree from the start.
        await page.getByRole('button', { name: 'Replace app' }).click()
        await expect(page.locator('main')).toHaveAttribute('data-mount', '2')
        await expect(page.getByRole('heading', { name: 'Remote fixture' })).toBeVisible()
        await expect(page.getByText('Checks 0')).toBeVisible()
        assert.deepEqual(errors, [])

        // The frame pool: a frame opened ahead connects hidden and is drawn at once when shown.
        const pooled = await context.newPage()
        pooled.on('pageerror', (error) => errors.push(error.message))
        await pooled.goto(origin + '/#pool')
        await pooled.getByRole('button', { name: 'Prepare app' }).click()
        await expect(pooled.locator('iframe')).toHaveCount(1)
        await expect(pooled.locator('iframe')).toBeHidden()
        await expect(pooled.getByRole('heading', { name: 'Remote fixture' })).toBeHidden()
        await expect
            .poll(() =>
                pooled.evaluate(() => {
                    const [pooledFrame] = window.fixturePool?.frames() ?? []
                    return pooledFrame?.state().phase === 'open' && pooledFrame.store.revision() > 0
                }),
            )
            .toBe(true)
        await pooled.evaluate(() => {
            const seen = { skeleton: false }
            Object.assign(window, { fixtureSkeleton: seen })
            new MutationObserver(() => {
                if (document.querySelector('output[aria-busy="true"]')) seen.skeleton = true
            }).observe(document.body, { childList: true, subtree: true })
        })
        await pooled.getByRole('button', { name: 'Show app' }).click()
        await expect(pooled.getByRole('heading', { name: 'Remote fixture' })).toBeVisible()
        assert.equal(
            await pooled.evaluate(() => Reflect.get(window, 'fixtureSkeleton').skeleton),
            false,
        )
        await expect(pooled.locator('iframe')).toHaveCount(1)
        await pooled.getByRole('button', { name: 'Check now' }).click()
        await expect(pooled.getByText('Checks 1')).toBeVisible()
        await expect(pooled.getByText('Checked')).toBeVisible()

        // Hiding the view closes its frame; showing again without one ahead starts the app fresh.
        await pooled.getByRole('button', { name: 'Hide app' }).click()
        await expect(pooled.locator('iframe')).toHaveCount(0)
        await pooled.getByRole('button', { name: 'Show app' }).click()
        await expect(pooled.getByRole('heading', { name: 'Remote fixture' })).toBeVisible()
        await expect(pooled.getByText('Checks 0')).toBeVisible()
        assert.deepEqual(errors, [])

        await Bun.write(
            report,
            JSON.stringify(
                {
                    browser: 'chromium',
                    checks: [
                        'opaque-hidden-frame',
                        'platform-drawn-tree',
                        'event-round-trip-and-toast',
                        'tabs-and-held-form-draft',
                        'focus-stays-out-of-frame',
                        'rejected-batch-retires-frame',
                        'new-frame-new-session',
                        'pooled-frame-connects-hidden',
                        'pooled-frame-drawn-without-skeleton',
                        'pooled-frame-closes-with-view',
                    ],
                },
                null,
                2,
            ) + '\n',
        )
    } finally {
        await browser.close()
    }
} finally {
    await server.stop(true)
    await rm(appDirectory, { recursive: true, force: true })
}
