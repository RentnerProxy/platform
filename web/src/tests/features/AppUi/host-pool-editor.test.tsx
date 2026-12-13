import { afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Root } from 'react-dom/client'
import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import type { AppUiSummary } from '@/lib/AppUi/contract.ts'
import {
    HOST_POOL_EDITOR,
    type HostPoolBinding,
    type HostPoolPreviewInput,
    type HostPoolSaveInput,
    type HostPoolSnapshot,
} from '@/lib/AppUi/host-pool-editor.ts'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'https://platform.test/' })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const hostId = '0198d98a-0000-7000-8000-000000000001'
const revision = 'a'.repeat(64)
const confirmation = 'b'.repeat(64)
const freshRevision = 'c'.repeat(64)
const freshConfirmation = 'd'.repeat(64)
const currentPool: HostPoolSnapshot = {
    revision: freshRevision,
    pool: {
        policy: 'first',
        members: [{ host: 'new-primary.internal', port: 8443 }],
    },
    primary: { host: 'new-primary.internal', port: 8443 },
}
const conflict = {
    ok: false,
    message: 'admin.proxyHosts.config.errors.configuration_conflict',
} as const
type Rejected = { ok: false; message: string }
const app: AppUiSummary = {
    appId: HOST_POOL_EDITOR.appId,
    installationId: 'pool-installation',
    generation: 2,
    uiBridgeVersion: '1.3.0',
    name: 'Load Balancer',
    slots: [],
    routes: ['edit'],
    dialogs: [],
    events: [],
    permissionKeys: [HOST_POOL_EDITOR.permission],
    pages: [],
    hostColumns: [],
    hostActions: [{ id: HOST_POOL_EDITOR.actionId, title: 'Edit pool', route: 'edit' }],
}
let installed = app
const load = mock(
    (_request: {
        data: HostPoolBinding
    }): Promise<{ ok: true; data: HostPoolSnapshot } | Rejected> =>
        Promise.resolve({
            ok: true,
            data: { revision, pool: null, primary: { host: 'primary.internal', port: 443 } },
        }),
)
const preview = mock(
    ({
        data,
    }: {
        data: HostPoolPreviewInput
    }): Promise<
        | {
              ok: true
              data: Pick<HostPoolPreviewInput, 'members' | 'policy'> & {
                  takesOwnership: boolean
                  confirmation: string
              }
          }
        | Rejected
    > =>
        Promise.resolve({
            ok: true,
            data: {
                policy: data.policy,
                members: data.members,
                takesOwnership: true,
                confirmation,
            },
        }),
)
const save = mock(
    (_request: { data: HostPoolSaveInput }): Promise<{ ok: true; data: string } | Rejected> =>
        Promise.resolve({ ok: true, data: 'applied' }),
)
const previewReturn = mock(() =>
    Promise.resolve({ ok: true, data: { domains: ['pool.test'], confirmation } }),
)
const returnPool = mock(() => Promise.resolve({ ok: true, data: true }))
const close = mock((_open: boolean) => undefined)
await mock.module('@/features/AppUi/AppUiProvider.tsx', () => ({
    useAppUi: () => ({ sessionId: 'session', apps: [installed] }),
}))
await mock.module('@/features/AppUi/AppUiFrame.tsx', () => ({
    default: () => <div data-test="sandboxed-frame" />,
}))
await mock.module('@/features/AppUi/HostPoolEditor/middleware.ts', () => ({
    loadHostPoolEditorHandler: load,
    previewHostPoolEditorHandler: preview,
    saveHostPoolEditorHandler: save,
    previewHostPoolReturnHandler: previewReturn,
    returnHostPoolToPlatformHandler: returnPool,
}))

function proxyHost(
    id: string,
    ownership: Pick<ProxyHostSummary, 'discovery' | 'appManaged'> = {},
): ProxyHostSummary {
    return {
        id,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        domains: ['pool.test'],
        forwardScheme: 'http',
        forwardHost: 'localhost',
        forwardPort: 80,
        enabled: true,
        certificateId: null,
        trustedCaId: null,
        forceHttps: false,
        verifyUpstreamTls: true,
        upstreamTlsServerName: null,
        ...ownership,
    }
}

const managedHosts = [
    proxyHost(hostId),
    proxyHost('0198d98a-0000-7000-8000-000000000002', { discovery: { state: 'managed' } }),
    proxyHost('0198d98a-0000-7000-8000-000000000003', { appManaged: true }),
]
await mock.module('@/features/AppUi/middleware.ts', () => ({
    readAppHostTablesHandler: () =>
        Promise.resolve([
            {
                installationId: app.installationId,
                generation: app.generation,
                coveredHostIds: managedHosts.map(({ id }) => id),
                columns: [],
            },
        ]),
}))

const { default: useAppHostTable } = await import('@/features/AppUi/Hooks/useAppHostTable.ts')
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { default: AppHostActionDialog } =
    await import('@/features/AppUi/Components/AppHostActionDialog.tsx')
let root: Root | undefined
const client = new QueryClient()
afterEach(async () => {
    await act(async () => root?.unmount())
    client.clear()
    document.body.replaceChildren()
    installed = app
    for (const call of [load, preview, save, close, previewReturn, returnPool]) call.mockClear()
})

async function render() {
    const div = document.body.appendChild(document.createElement('div'))
    root = createRoot(div)
    await act(async () =>
        root?.render(
            withTestLanguage(
                <QueryClientProvider client={client}>
                    <AppHostActionDialog
                        open
                        installationId={app.installationId}
                        hostId={hostId}
                        hostDomains={['pool.test']}
                        actionId={HOST_POOL_EDITOR.actionId}
                        onOpenChange={close}
                    />
                </QueryClientProvider>,
            ),
        ),
    )
}

async function displayed(selector: string) {
    for (let attempt = 0; attempt < 30; attempt++) {
        const node = document.querySelector<HTMLElement>(selector)
        if (node) return node
        // oxlint-disable-next-line no-await-in-loop -- Flush React Query notifications before checking the rendered view again.
        await act(async () => Bun.sleep(1))
    }
    throw new Error('Missing element ' + selector)
}

function button(text: string) {
    return Array.from(document.querySelectorAll('button')).find(
        ({ textContent }) => textContent === text,
    )
}

async function clickButton(text: string) {
    const target = button(text)
    if (!target || target.disabled) throw new Error('Unavailable button: ' + text)
    await act(async () => {
        target.click()
        await Bun.sleep(10)
    })
}

async function changeTarget(host: string) {
    await editField('form input[id$="-host"]', host)
}

function draftTarget() {
    return document.querySelector<HTMLInputElement>('form input[id$="-host"]')?.value
}

async function reloadInBackground() {
    await act(async () => {
        await client.invalidateQueries({ queryKey: ['app-host-pool'] })
        await Bun.sleep(10)
    })
}

async function reviewAndConfirmOnFreshRevision() {
    const current = await displayed('section[aria-labelledby$="-current"]')
    expect(current.textContent).toContain('new-primary.internal:8443')
    expect(current.textContent).toContain('Primary / secondary (ordered)')
    expect(draftTarget()).toBe('draft.internal')
    preview.mockResolvedValueOnce({
        ok: true,
        data: {
            policy: 'round_robin',
            members: [{ host: 'draft.internal', port: 443 }],
            takesOwnership: true,
            confirmation: freshConfirmation,
        },
    })
    await clickButton('Preview')
    expect(preview.mock.lastCall?.[0].data).toMatchObject({
        revision: freshRevision,
        members: [{ host: 'draft.internal', port: 443 }],
    })
    expect(document.querySelector('section[aria-labelledby$="-preview"]')?.textContent).toContain(
        'draft.internal:443',
    )
    await clickButton('Take over and save')
    expect(save.mock.lastCall?.[0].data).toMatchObject({
        revision: freshRevision,
        confirmation: freshConfirmation,
    })
}

test('the official edit action reviews the selected host before saving through Platform', async () => {
    await render()
    const form = await displayed('form')
    expect(load).toHaveBeenCalledWith(
        expect.objectContaining({
            data: { installationId: app.installationId, generation: app.generation, hostId },
        }),
    )
    expect(document.querySelector('[data-test="sandboxed-frame"]')).toBeNull()
    await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        await Bun.sleep(10)
    })
    const reviewed = await displayed('section[aria-labelledby]')
    expect(reviewed.textContent).toContain('primary.internal:443')
    expect(reviewed.textContent).toContain('before uninstalling the app')
    expect(save).not.toHaveBeenCalled()
    const confirmButton = Array.from(reviewed.querySelectorAll('button')).find(
        ({ textContent }) => textContent === 'Take over and save',
    )
    expect(confirmButton).toBeDefined()
    await act(async () => {
        confirmButton?.click()
        await Bun.sleep(10)
    })
    expect(save).toHaveBeenCalledWith({
        data: {
            installationId: app.installationId,
            generation: app.generation,
            hostId,
            revision,
            confirmation,
            takeOwnership: true,
            policy: 'round_robin',
            members: [{ host: 'primary.internal', port: 443 }],
        },
    })
})

async function editField(selector: string, value: string) {
    const field = await displayed(selector)
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
            field,
            value,
        )
        field.dispatchEvent(new Event('input', { bubbles: true }))
    })
}

async function clickLabel(label: string) {
    const target = await displayed('button[aria-label="' + label + '"]')
    await act(async () => {
        target.click()
        await Bun.sleep(5)
    })
}

test('retries a failed load and edits the existing ordered pool without claiming it again', async () => {
    load.mockResolvedValueOnce({ ok: false, message: 'appUi.unavailable' })
    load.mockResolvedValueOnce({ ok: true, data: currentPool })
    await render()
    await displayed('output[role="alert"]')
    expect(preview).not.toHaveBeenCalled()
    await clickButton('Try again')
    await displayed('form')
    expect(load).toHaveBeenCalledTimes(2)
    expect(draftTarget()).toBe('new-primary.internal')
    await clickButton('Add target')
    await clickButton('Preview')
    expect(preview).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')).not.toBeNull()
    await editField('fieldset:nth-of-type(2) input[id$="-host"]', 'added.internal')
    await editField('fieldset:nth-of-type(2) input[id$="-port"]', '8081')
    await clickLabel('Move target 2 up')
    expect(draftTarget()).toBe('added.internal')
    await clickLabel('Move target 1 down')
    expect(draftTarget()).toBe('new-primary.internal')
    await clickLabel('Move target 2 up')
    await clickButton('Preview')
    expect(preview.mock.lastCall?.[0].data).toMatchObject({
        policy: 'first',
        members: [{ host: 'added.internal', port: 8081 }, currentPool.primary],
    })
    await clickButton('Edit')
    expect(save).not.toHaveBeenCalled()
    expect(draftTarget()).toBe('added.internal')
    await clickLabel('Remove target 2')
    expect(document.querySelectorAll('fieldset')).toHaveLength(1)
    await clickLabel('Target selection')
    await displayed('[role="listbox"]')
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (item) => item.textContent?.trim() === 'Round robin',
    )
    if (!option) throw new Error('Missing policy option')
    await act(async () => {
        option.dispatchEvent(
            new PointerEvent('pointerup', {
                bubbles: true,
                button: 0,
                cancelable: true,
                pointerType: 'mouse',
            }),
        )
        option.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    const changed = {
        policy: 'round_robin' as const,
        members: [{ host: 'added.internal', port: 8081 }],
    }
    preview.mockResolvedValueOnce({
        ok: true,
        data: { ...changed, takesOwnership: false, confirmation: freshConfirmation },
    })
    await clickButton('Preview')
    expect(preview.mock.lastCall?.[0].data).toMatchObject(changed)
    expect(button('Take over and save')).toBeUndefined()
    await clickButton('Save changes')
    expect(save.mock.lastCall?.[0].data).toMatchObject({
        ...changed,
        revision: freshRevision,
        confirmation: freshConfirmation,
        takeOwnership: false,
    })
})

test('a background revision change invalidates confirmation and preserves the draft through a failed reload', async () => {
    await render()
    await changeTarget('draft.internal')
    await clickButton('Preview')
    const oldConfirm = button('Take over and save')
    expect(oldConfirm).toBeDefined()

    load.mockResolvedValueOnce({ ok: true, data: currentPool })
    await reloadInBackground()
    expect(button('Take over and save')).toBeUndefined()
    expect(button('Preview')?.disabled).toBe(true)
    expect(draftTarget()).toBe('draft.internal')
    expect(save).not.toHaveBeenCalled()

    load.mockResolvedValueOnce({ ok: false, message: 'appUi.unavailable' })
    await clickButton('Reload saved settings')
    expect(button('Preview')?.disabled).toBe(true)
    expect(draftTarget()).toBe('draft.internal')
    expect(document.querySelector('section[aria-labelledby$="-current"]')).toBeNull()

    load.mockResolvedValueOnce({ ok: true, data: currentPool })
    await clickButton('Reload saved settings')
    await reviewAndConfirmOnFreshRevision()
    expect(save).toHaveBeenCalledTimes(1)
})

test.each(['preview', 'save'] as const)(
    'a rejected %s requires reloading the saved targets and a fresh review',
    async (rejected) => {
        await render()
        await changeTarget('draft.internal')
        if (rejected === 'preview') preview.mockResolvedValueOnce(conflict)
        await clickButton('Preview')
        if (rejected === 'save') {
            save.mockResolvedValueOnce(conflict)
            await clickButton('Take over and save')
        }
        expect(draftTarget()).toBe('draft.internal')
        expect(button('Take over and save')).toBeUndefined()
        expect(button('Preview')?.disabled).toBe(true)
        expect(close).not.toHaveBeenCalled()

        load.mockResolvedValueOnce({ ok: true, data: currentPool })
        await clickButton('Reload saved settings')
        await reviewAndConfirmOnFreshRevision()
        expect(save).toHaveBeenCalledTimes(rejected === 'save' ? 2 : 1)
    },
)

test('an unrelated app action never opens the trusted pool editor', async () => {
    installed = { ...app, appId: 'fixture.unrelated' }
    await render()
    await displayed('[data-test="sandboxed-frame"]')
    expect(load).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
})

test('the trusted editor does not mount without the app permission', async () => {
    installed = { ...app, permissionKeys: [] }
    await render()
    expect(document.querySelector('form')).toBeNull()
    expect(load).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
})

function RowActions() {
    const { actionsFor } = useAppHostTable(managedHosts)
    return managedHosts.map((host, index) => {
        const actions = actionsFor(host.id)
        return actions.length > 0 ? (
            <output key={host.id} data-actions={index}>
                {actions.map(({ label }) => label).join(', ')}
            </output>
        ) : null
    })
}

test('managed hosts retain the read action but never offer the official pool editor', async () => {
    installed = {
        ...app,
        hostActions: [
            ...app.hostActions,
            { id: 'view-upstream-pool', route: 'overview', title: 'View pool' },
        ],
    }
    root = createRoot(document.body.appendChild(document.createElement('div')))
    await act(async () =>
        root?.render(
            withTestLanguage(
                <QueryClientProvider client={client}>
                    <RowActions />
                </QueryClientProvider>,
            ),
        ),
    )
    expect((await displayed('[data-actions="0"]')).textContent).toBe('Edit pool, View pool')
    expect((await displayed('[data-actions="1"]')).textContent).toBe('View pool')
    expect((await displayed('[data-actions="2"]')).textContent).toBe('View pool')
})

const { default: HostPoolManagementNotice } =
    await import('@/features/Admin/ProxyHostManagement/Components/ProxyHostFormModal/Components/HostPoolManagementNotice.tsx')
const { default: useHostPoolReturn } =
    await import('@/features/Admin/ProxyHostManagement/Components/ProxyHostFormModal/Hooks/useHostPoolReturn.ts')

function ReturnNoticeFixture({ onReturned }: { readonly onReturned: () => void }) {
    const controller = useHostPoolReturn(hostId, onReturned)
    return (
        <HostPoolManagementNotice
            controller={controller}
            disabled={false}
            confirm={controller.handler.confirm}
        />
    )
}

test('the host form returns management only after reviewing the affected domains', async () => {
    root = createRoot(document.body.appendChild(document.createElement('div')))
    const onReturned = mock(() => undefined)
    await act(async () =>
        root?.render(
            withTestLanguage(
                <QueryClientProvider client={client}>
                    <ReturnNoticeFixture onReturned={onReturned} />
                </QueryClientProvider>,
            ),
        ),
    )
    const review = await displayed('button')
    expect(review.textContent).toBe('Return pool to Platform')
    await act(async () => {
        review.click()
        await Bun.sleep(10)
    })
    const confirm = await displayed('button + button')
    expect(previewReturn).toHaveBeenCalledWith({ data: { hostId } })
    expect(document.body.textContent).toContain('pool.test')
    expect(returnPool).not.toHaveBeenCalled()
    await act(async () => {
        document.querySelector('button')?.click()
        await Bun.sleep(10)
    })
    expect(document.querySelector('button + button')).toBeNull()
    expect(returnPool).not.toHaveBeenCalled()
    await act(async () => {
        document.querySelector('button')?.click()
        await Bun.sleep(10)
    })
    const fresh = await displayed('button + button')
    expect(fresh).not.toBe(confirm)
    await act(async () => {
        fresh.click()
        await Bun.sleep(10)
    })
    expect(returnPool).toHaveBeenCalledWith({ data: { hostId, confirmation } })
    await displayed('output')
    expect(onReturned).toHaveBeenCalledTimes(1)
})
