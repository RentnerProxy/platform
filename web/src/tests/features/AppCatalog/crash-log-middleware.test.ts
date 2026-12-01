import { beforeEach, expect, mock, test } from 'bun:test'
import * as start from '@tanstack/react-start'
import * as startServer from '@tanstack/react-start/server'
import * as catalogTransport from '@/server/AppRuntime/catalog/transport.server.ts'
import * as uiTransport from '@/server/AppRuntime/ui/transport.server.ts'
import * as sessions from '@/server/Auth/Access/sessions.service.ts'

const installationId = 'greeting-test'
const headers = new Headers()
let roles: string[] | null = null
let method: string | undefined
const readCrashLog = mock<typeof catalogTransport.nativeCatalogCrashLog>(async () => null)

await mock.module('@tanstack/react-start', () => ({
    ...start,
    createServerFn: (options: { method: string }) => {
        let schema: { parse(input: unknown): unknown } | undefined
        const builder = {
            validator: (validator: typeof schema) => {
                schema = validator
                method = options.method
                return builder
            },
            handler:
                (handle: (context: { data: unknown }) => unknown) =>
                async ({ data }: { data: unknown }) =>
                    handle({ data: schema?.parse(data) }),
        }
        return builder
    },
    createServerOnlyFn: (handle: unknown) => handle,
}))
await mock.module('@tanstack/react-start/server', () => ({
    ...startServer,
    getRequest: () => new Request('https://appliance.example.test'),
    setResponseHeader: (name: string, value: string) => {
        headers.set(name, value)
    },
}))
await mock.module('@/server/Auth/Access/sessions.service.ts', () => ({
    ...sessions,
    getCurrentSessionService: async () => (roles === null ? null : { user: { roles } }),
}))
await mock.module('@/server/AppRuntime/catalog/transport.server.ts', () => ({
    ...catalogTransport,
    nativeCatalogCrashLog: readCrashLog,
}))
await mock.module('@/server/AppRuntime/ui/transport.server.ts', () => ({
    ...uiTransport,
    appUiEnabled: () => true,
    appUiSignal: (request: Request) => request.signal,
}))

const { getAppCatalogCrashLogHandler: read } = await import('@/features/AppCatalog/middleware.ts')

beforeEach(() => {
    roles = null
    headers.delete('Cache-Control')
    readCrashLog.mockClear()
})

test.each(['anonymous', 'admin', 'viewer'])('denies a non-Owner session (%s)', async (caller) => {
    roles = caller === 'anonymous' ? null : [caller]
    await expect(read({ data: installationId })).resolves.toBe('forbidden')
    expect(headers.get('Cache-Control')).toBe('private, no-store')
    expect(readCrashLog).not.toHaveBeenCalled()
})

test('validates the installation ID and handles missing stderr for an Owner', async () => {
    roles = ['owner']
    expect(method).toBe('GET')
    await expect(read({ data: 'greeting/test' })).rejects.toThrow()
    expect(readCrashLog).not.toHaveBeenCalled()

    await expect(read({ data: installationId })).resolves.toBeNull()
    expect(headers.get('Cache-Control')).toBe('private, no-store')
    expect(readCrashLog).toHaveBeenCalledWith(installationId, expect.any(AbortSignal))
})

test('returns the last crash to an Owner with caching disabled', async () => {
    roles = ['owner']
    const crash = { generation: 1, stderr: 'Process ended unexpectedly.' }
    readCrashLog.mockResolvedValueOnce(crash)
    await expect(read({ data: installationId })).resolves.toEqual(crash)
    expect(headers.get('Cache-Control')).toBe('private, no-store')
})
