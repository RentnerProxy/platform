import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import renderLogicHook from '@/tests/Helpers/renderLogicHook.tsx'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { proxyHostManagementQueryKeys } from '@/lib/Admin/ProxyHostManagement/proxyHostManagementCache.ts'
import type { ProxyHostActionResult } from '@/lib/ProxyRuntime/Types/proxy-runtime.types.ts'
import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import { toast } from '@rentnerkev/toasts'

const host = {
    id: 'proxy-1',
    domains: ['app.example.com'],
    forwardScheme: 'http',
    forwardHost: 'app',
    forwardPort: 8080,
    enabled: true,
    certificateId: null,
    accessPolicyId: null,
    tags: [],
    createdAt: new Date(),
    updatedAt: new Date(),
} as unknown as ProxyHostSummary
const success: ProxyHostActionResult = { success: true, message: 'saved', runtimeStatus: 'applied' }
const page = mock(async (_input: unknown) => ({
    hosts: [host],
    total: 1,
    tags: [],
    domains: host.domains,
}))
const enable = mock(async (_input: unknown): Promise<ProxyHostActionResult> => success)
await mock.module('@/features/Admin/ProxyHostManagement/middleware.ts', () => ({
    applyProxyConfigurationHandler: async () => success,
    deleteProxyHostHandler: async () => success,
    disableProxyHostHandler: async () => success,
    enableProxyHostHandler: enable,
    getProxyRuntimeStatusHandler: async () => ({ available: true, state: 'synced' }),
    getProxyHostPageHandler: page,
}))
await mock.module('@/features/Admin/HostTags/middleware.ts', () => ({
    getHostTagCatalogHandler: async () => ({ revision: 0, tags: [] }),
    mutateHostTagHandler: async () => ({ success: true, value: { revision: 1, tags: [] } }),
}))
await mock.module('@/shared/Live/Hooks/useLiveInvalidation.ts', () => ({
    default: () => undefined,
}))
const { default: useManagement } =
    await import('@/features/Admin/ProxyHostManagement/Hooks/useProxyHostManagementLogic.ts')

let dispose: (() => Promise<void>) | undefined
afterEach(async () => {
    await dispose?.()
    dispose = undefined
    mock.restore()
})

// The table builds its columns from these handlers and remounts every row cell when one of them
// changes, which closes an open row menu. A refresh or a running mutation must not change them.
test('row actions keep their identity while the page refreshes and a mutation runs', async () => {
    spyOn(toast, 'success').mockImplementation(() => '')
    const hook = await renderLogicHook(() =>
        useManagement({ permissions: Object.values(PERMISSIONS) }),
    )
    dispose = hook.dispose
    await hook.waitFor((value) => !value.state.isLoading)
    const before = { ...hook.current.handler }

    const loads = page.mock.calls.length
    await hook.run((_value) =>
        hook.client.invalidateQueries({ queryKey: proxyHostManagementQueryKeys.all }),
    )
    await hook.waitFor(() => page.mock.calls.length > loads)
    await hook.run((value) => value.handler.enable(host))
    await hook.waitFor((value) => !value.state.isMutating)
    expect(enable).toHaveBeenCalledWith({ data: { proxyHostId: host.id } })

    const after = hook.current.handler
    for (const name of [
        'openDelete',
        'openDisable',
        'enable',
        'openEditor',
        'openDuplicate',
        'openConfigEditor',
        'openDomainCheck',
        'openMonitoring',
        'openAppMonitoring',
        'openAppAction',
        'openCertificateRequest',
    ] as const) {
        expect(after[name], name).toBe(before[name])
    }
})
