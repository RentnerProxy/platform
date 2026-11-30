import { beforeEach, expect, mock, test } from 'bun:test'

let session: { user: { roles: string[] } } | null = null
const headers = new Map<string, string>()

await mock.module('@tanstack/react-start', () => ({
    createServerFn: () => ({ handler: (handle: () => unknown) => handle }),
}))
await mock.module('@tanstack/react-start/server', () => ({
    setResponseHeader: (name: string, value: string) => {
        headers.set(name, value)
    },
}))
await mock.module('@/server/Auth/Access/sessions.service.ts', () => ({
    getCurrentSessionService: async () => session,
}))
await mock.module('@/server/AppRuntime/ui/dev-preview.server.ts', () => ({
    appUiDevDirectory: () => '/work/app/ui',
    appUiDevApi: () => new URL('http://127.0.0.1:8787/call'),
}))

const { readAppUiDevPreviewStatusHandler } = await import(
    '@/features/AppUiDevPreview/middleware.ts'
)
const read = readAppUiDevPreviewStatusHandler as unknown as () => Promise<unknown>

beforeEach(() => headers.clear())

test('Only the owner learns where the preview reads its UI and operations from', async () => {
    session = { user: { roles: ['owner'] } }
    expect(await read()).toEqual({ directory: '/work/app/ui', api: 'http://127.0.0.1:8787/call' })
    expect(headers.get('Cache-Control')).toBe('private, no-store')
    for (const other of [null, { user: { roles: ['viewer'] } }]) {
        session = other
        // oxlint-disable-next-line no-await-in-loop -- Each caller reads its own answer.
        expect(await read()).toEqual({ directory: null, api: null })
    }
})
