import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Root } from 'react-dom/client'

import withTestLanguage, { catalogs, withLanguageRoot } from '@/tests/Helpers/withTestLanguage.tsx'
import type {
    ApplicationUpdate,
    ApplicationUpdateResult,
    UpgradePreviewFeature,
} from '@/features/ApplicationVersion/Types/application-update.types.ts'
import type { ApplicationUpgradePreviewQuery } from '@/features/ApplicationVersion/Types/application-update-dialog.types.ts'

if (!GlobalRegistrator.isRegistered)
    GlobalRegistrator.register({ settings: { device: { prefersReducedMotion: 'reduce' } } })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { ToastProvider, toast } = await import('@rentnerkev/toasts')
const { TOAST_PROVIDER_PROPS } = await import('@/config/toast.config.ts')
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { default: ApplicationUpdateDialog } =
    await import('@/features/ApplicationVersion/Components/ApplicationUpdateDialog.tsx')
let root: Root | null = null

const result: ApplicationUpdateResult = {
    status: 'available',
    checkedAt: null,
    currentChannel: 'beta',
    latest: {
        version: '1.0.0-beta.2',
        tag: 'v1.0.0-beta.2',
        channel: 'beta',
        url: 'https://github.com/RentnerProxy/platform/releases/tag/v1.0.0-beta.2',
        notes: '<img src=x onerror=alert(1)> **Release**',
        image: {
            status: 'verified',
            reference: `ghcr.io/rentnerproxy/platform@sha256:${'a'.repeat(64)}`,
            digest: `sha256:${'a'.repeat(64)}`,
            platform: 'linux/amd64',
        },
        compatibility: {
            status: 'supported',
            minimumVersion: 'v1.0.0-beta.1',
            intermediateVersion: null,
        },
        appRequirements: { status: 'pending', environment: null, features: [] },
    },
}

const verifiedRequirements: ApplicationUpdate['appRequirements'] = {
    status: 'verified',
    environment: {
        runtimeProfile: 'rentnerproxy-linux-v1',
        platformApi: '1.1.0',
        appProtocol: '1.0.0',
        uiBridge: '1.0.0',
        engineCapabilities: [],
    },
    features: [{ domain: 'monitoring', status: 'retired', apps: ['rentnerproxy.monitoring'] }],
}

const feature: UpgradePreviewFeature = {
    domain: 'monitoring',
    target: 'retired',
    apps: ['rentnerproxy.monitoring'],
    owner: 'platform',
    configured: true,
    references: 3,
    providers: [],
}

async function render(
    data: ApplicationUpdateResult | undefined,
    open = true,
    preview?: ApplicationUpgradePreviewQuery,
) {
    if (!root) {
        const container = document.createElement('div')
        document.body.append(container)
        root = withLanguageRoot(createRoot(container))
    }
    await act(async () =>
        root!.render(
            <ToastProvider {...TOAST_PROVIDER_PROPS}>
                <ApplicationUpdateDialog
                    data={data}
                    preview={preview}
                    open={open}
                    onOpenChange={() => {}}
                />
            </ToastProvider>,
        ),
    )
    return document.querySelector<HTMLElement>('[role="dialog"]')!
}

afterEach(async () => {
    await act(async () => root?.unmount())
    root = null
    toast.dismissAll()
    document.body.replaceChildren()
})

test('shows release identity, plain text notes, immutable reference and manual safety guidance', async () => {
    const dialog = await render(result)
    expect(dialog.textContent).toContain('Installed version')
    expect(dialog.textContent).toContain('1.0.0-beta.2')
    expect(dialog.textContent).toContain('Beta')
    expect(dialog.textContent).toContain('linux/amd64')
    expect(dialog.textContent).toContain('Minimum source version')
    expect(dialog.textContent).toContain('1.0.0-beta.1')
    expect(dialog.textContent).toContain('<img src=x onerror=alert(1)> **Release**')
    expect(dialog.querySelector('img')).toBeNull()
    expect(dialog.querySelector('a')?.href).toBe(result.latest!.url)
    expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
    expect(dialog.textContent).not.toContain('ghcr.io/rentnerkev/rentnerproxy:v1.0.0-beta.1')
    expect(dialog.querySelector('[aria-label="Release notes"]')?.getAttribute('tabindex')).toBe('0')
    for (const text of [
        'backup:production',
        'RENTNERPROXY_IMAGE',
        'bootstrap/secrets-v1.json',
        'fresh volume',
        '--resume --confirm-replace',
        'proxy traffic',
        'v1.0.0-beta.1',
    ])
        expect(dialog.textContent).toContain(text)
})

test('clipboard rejection retains a selectable reference and announces manual fallback', async () => {
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
            writeText: async () => {
                throw new Error('denied')
            },
        },
    })
    const dialog = await render(result)
    const copy = [...dialog.querySelectorAll('button')].find(
        (button) => button.textContent === 'Copy image reference',
    )!
    await act(async () => copy.click())
    expect(document.querySelectorAll('.rentnerproxy-toast-error')).toHaveLength(1)
    expect(document.querySelector('.rentnerproxy-toast-error')?.textContent).toContain(
        catalogs.en.toast.titles.error,
    )
    expect(document.querySelector('.rentnerproxy-toast-error')?.textContent).toContain(
        catalogs.en.updates.copyStates.failed,
    )
    expect(dialog.querySelector('textarea')?.closest('section')?.textContent).not.toContain(
        catalogs.en.updates.copyStates.failed,
    )
    expect(dialog.querySelector('output')?.textContent).toBe(catalogs.en.updates.copyHint)
    expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
})

test('pending and blocked upgrades have no copy action; refetch failure removes verified data', async () => {
    const dialog = await render({
        ...result,
        latest: {
            ...result.latest!,
            image: { ...result.latest!.image, status: 'pending', reference: null },
            compatibility: {
                status: 'requires-beta1',
                minimumVersion: null,
                intermediateVersion: 'v1.0.0-beta.1',
            },
        },
    })
    expect(dialog.textContent).toContain('Direct upgrade is blocked')
    expect(dialog.textContent).toContain('ghcr.io/rentnerkev/rentnerproxy:v1.0.0-beta.1')
    expect(dialog.textContent).toContain('Required intermediate version')
    expect(dialog.textContent).toContain('not yet verified')
    expect(dialog.querySelector('textarea')).toBeNull()
    await render(undefined)
    expect(document.querySelector('textarea')).toBeNull()
    expect(dialog.textContent).toContain('Update information is unavailable')
    expect(dialog.textContent).toContain('No release notes')
})

test('verified target images cannot be copied before the required Beta 1 intermediate upgrade', async () => {
    const dialog = await render(result)
    expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
    await render({
        ...result,
        currentChannel: 'alpha',
        latest: {
            ...result.latest!,
            compatibility: {
                status: 'requires-beta1',
                minimumVersion: 'v1.0.0-beta.1',
                intermediateVersion: 'v1.0.0-beta.1',
            },
        },
    })
    expect(dialog.textContent).toContain('Direct upgrade is blocked')
    expect(dialog.textContent).toContain('ghcr.io/rentnerkev/rentnerproxy:v1.0.0-beta.1')
    expect(dialog.querySelector('textarea') === null).toBe(true)
    expect(dialog.textContent).not.toContain('Copy image reference')
})

test('verified references remain available for manual review of unsupported upgrade paths', async () => {
    const dialog = await render({
        ...result,
        latest: {
            ...result.latest!,
            compatibility: {
                status: 'unsupported',
                minimumVersion: null,
                intermediateVersion: null,
            },
        },
    })
    expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
    expect(dialog.textContent).toContain('Copy image reference')
})

test('without published app requirements the preview explains why it is missing', async () => {
    const dialog = await render(result)
    const section = dialog.querySelector(`[aria-label="${catalogs.en.updates.preview.title}"]`)!
    expect(section.textContent).toContain(catalogs.en.updates.preview.requirements.pending)
    expect(section.querySelector('ul')).toBeNull()
    expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
})

test('incompatible combinations hide the verified reference and name every issue', async () => {
    const latest = { ...result.latest!, appRequirements: verifiedRequirements }
    const dialog = await render({ ...result, latest }, true, {
        loading: false,
        preview: {
            status: 'blocked',
            features: [feature],
            apps: [
                {
                    installationId: 'app-dns',
                    appId: 'example.dns',
                    version: '2.1.0',
                    state: 'running',
                    providers: ['dns'],
                    target: 'incompatible',
                },
            ],
            issues: [
                {
                    kind: 'app-incompatible',
                    installationId: 'app-dns',
                    appId: 'example.dns',
                    version: '2.1.0',
                },
                {
                    kind: 'feature-retired-without-app',
                    domain: 'monitoring',
                    apps: ['rentnerproxy.monitoring'],
                },
            ],
        },
    })
    const section = dialog.querySelector(`[aria-label="${catalogs.en.updates.preview.title}"]`)!
    expect(section.textContent).toContain(catalogs.en.updates.preview.status.blocked)
    const issues = section.querySelector(
        `[aria-label="${catalogs.en.updates.preview.issuesTitle}"]`,
    )!
    expect(issues.querySelectorAll('li')).toHaveLength(2)
    expect(issues.textContent).toContain('example.dns 2.1.0 does not run on the target release')
    expect(issues.textContent).toContain(
        'no longer includes the built-in Monitoring feature. Install one of these apps and complete its handoff first: rentnerproxy.monitoring.',
    )
    expect(section.textContent).toContain(catalogs.en.updates.preview.target.retired)
    expect(section.textContent).toContain(`${catalogs.en.updates.preview.references}: 3`)
    expect(section.textContent).toContain(catalogs.en.updates.preview.apps.incompatible)
    expect(dialog.querySelector('textarea')).toBeNull()
    expect(dialog.textContent).not.toContain(catalogs.en.updates.copy)
})

test('ready, incomplete and restricted previews keep the verified reference', async () => {
    const latest = { ...result.latest!, appRequirements: verifiedRequirements }
    const dialog = await render({ ...result, latest }, true, { loading: true, preview: undefined })
    expect(dialog.textContent).toContain(catalogs.en.updates.preview.loading)
    for (const [preview, text] of [
        [
            {
                status: 'ready',
                features: [{ ...feature, target: 'built-in', apps: [] }],
                apps: [],
                issues: [],
            },
            catalogs.en.updates.preview.status.ready,
        ],
        [
            { status: 'incomplete', features: [feature], apps: null, issues: [] },
            catalogs.en.updates.preview.appsUnavailable,
        ],
        [{ status: 'forbidden' }, catalogs.en.updates.preview.status.forbidden],
    ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- Each state rerenders the same dialog.
        await render({ ...result, latest }, true, { loading: false, preview })
        expect(dialog.textContent).toContain(text)
        expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
    }
})

test('untrusted release links fall back to the official release listing', async () => {
    const dialog = await render({
        ...result,
        latest: { ...result.latest!, url: 'https://example.test/unsafe' },
    })
    expect(dialog.querySelector('a')?.href).toBe(
        'https://github.com/RentnerProxy/platform/releases',
    )
})

test('German guidance localizes the complete upgrade and recovery flow', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () =>
        root!.render(
            withTestLanguage(
                <ApplicationUpdateDialog data={result} open onOpenChange={() => {}} />,
                'de',
            ),
        ),
    )
    const dialog = document.querySelector('[role="dialog"]')!
    for (const text of [
        'RentnerProxy aktualisieren',
        'Installierte Version',
        'Wartungsfenster',
        'Image-Referenz',
        'Wiederherstellung',
        'SHA-256',
        'bootstrap/secrets-v1.json',
    ])
        expect(dialog.textContent).toContain(text)
    expect(dialog.textContent).not.toContain('updates.')
})

test('copy success reports one localized toast and keeps the manual reference and action label', async () => {
    const write = mock(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: write },
    })
    const dialog = await render(result)
    const copy = [...dialog.querySelectorAll('button')].find(
        (button) => button.textContent === catalogs.en.updates.copy,
    )!
    await act(async () => copy.click())
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith(result.latest!.image.reference!)
    expect(document.querySelectorAll('.rentnerproxy-toast-success')).toHaveLength(1)
    const notification = document.querySelector('.rentnerproxy-toast-success')!
    expect(notification.textContent).toContain(catalogs.en.toast.titles.success)
    expect(notification.textContent).toContain(catalogs.en.updates.copyStates.copied)
    expect(dialog.querySelector('textarea')?.closest('section')?.textContent).not.toContain(
        catalogs.en.updates.copyStates.copied,
    )
    expect(copy.textContent).toBe(catalogs.en.updates.copy)
    expect(dialog.querySelector('textarea')?.value).toBe(result.latest!.image.reference!)
    expect(dialog.querySelector('textarea')?.readOnly).toBe(true)
    expect(dialog.querySelector('output')?.textContent).toBe(catalogs.en.updates.copyHint)
})

for (const transition of ['close', 'reference', 'unmount'] as const) {
    for (const outcome of ['resolve', 'reject'] as const) {
        test(`ignores clipboard ${outcome} after update-dialog ${transition}`, async () => {
            let resolve!: () => void
            let reject!: (error: Error) => void
            const write = mock(
                () =>
                    new Promise<void>((done, fail) => {
                        resolve = done
                        reject = fail
                    }),
            )
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: { writeText: write },
            })
            const dialog = await render(result)
            const copy = [...dialog.querySelectorAll('button')].find(
                (button) => button.textContent === catalogs.en.updates.copy,
            )!
            await act(async () => copy.click())
            expect(write).toHaveBeenCalledTimes(1)
            if (transition === 'close') await render(result, false)
            else if (transition === 'unmount') {
                await act(async () => root?.unmount())
                root = null
            } else {
                await render({
                    ...result,
                    latest: {
                        ...result.latest!,
                        image: {
                            ...result.latest!.image,
                            reference: `ghcr.io/rentnerproxy/platform@sha256:${'b'.repeat(64)}`,
                        },
                    },
                })
                expect(document.querySelector('textarea')?.value).toContain('b'.repeat(64))
            }
            await act(async () => {
                if (outcome === 'resolve') resolve()
                else reject(new Error('private clipboard failure'))
            })
            expect(document.querySelector('.rentnerproxy-toast-success')).toBeNull()
            expect(document.querySelector('.rentnerproxy-toast-error')).toBeNull()
        })
    }
}

for (const latest of ['success', 'error'] as const) {
    test(`only reports the latest image-reference copy ${latest} when requests finish in reverse order`, async () => {
        let finishOld!: () => void
        let failOld!: (error: Error) => void
        const write = mock(() => Promise.resolve()).mockReturnValueOnce(
            new Promise<void>((done, fail) => {
                finishOld = done
                failOld = fail
            }),
        )
        if (latest === 'success') write.mockResolvedValueOnce(undefined)
        else write.mockRejectedValueOnce(new Error('new clipboard failure'))
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write },
        })
        const success = spyOn(toast, 'success')
        const error = spyOn(toast, 'error')
        try {
            const dialog = await render(result)
            const copy = [...dialog.querySelectorAll('button')].find(
                (button) => button.textContent === catalogs.en.updates.copy,
            )!
            await act(async () => copy.click())
            await act(async () => copy.click())
            expect(write).toHaveBeenCalledTimes(2)
            await act(async () => {
                if (latest === 'success') failOld(new Error('old clipboard failure'))
                else finishOld()
            })
            expect(success).toHaveBeenCalledTimes(latest === 'success' ? 1 : 0)
            expect(error).toHaveBeenCalledTimes(latest === 'error' ? 1 : 0)
        } finally {
            success.mockRestore()
            error.mockRestore()
        }
    })
}

test('shows which app refused a handoff, why and when, and renders its detail as plain text', async () => {
    const latest = { ...result.latest!, appRequirements: verifiedRequirements }
    const detail = '<img src=x onerror=alert(1)> wrong header'
    const dialog = await render({ ...result, latest }, true, {
        loading: false,
        preview: {
            status: 'blocked',
            features: [
                {
                    ...feature,
                    refusals: [
                        {
                            appId: 'rentnerproxy.monitoring',
                            reason: 'unsupportedFormat',
                            at: '2026-11-28T18:30:00.000Z',
                            detail,
                        },
                    ],
                },
                { ...feature, domain: 'dns' },
            ],
            apps: [],
            issues: [{ kind: 'feature-handoff-pending', domain: 'monitoring' }],
        },
    })
    const section = dialog.querySelector(`[aria-label="${catalogs.en.updates.preview.title}"]`)!
    const items = [...section.querySelectorAll('li')].filter((item) =>
        item.textContent?.includes(catalogs.en.updates.preview.references),
    )
    expect(items).toHaveLength(2)
    const text = items[0]!.textContent!
    expect(text).toContain('rentnerproxy.monitoring refused the handoff')
    expect(text).toContain(catalogs.en.updates.preview.refusalReasons.unsupportedFormat)
    expect(text).toContain('2026')
    expect(text).toContain('18:30:00')
    // The app's text is data: it appears verbatim and creates no element.
    expect(text).toContain(detail)
    expect(items[0]!.querySelector('img')).toBeNull()
    expect(items[1]!.textContent).not.toContain('refused the handoff')
})
