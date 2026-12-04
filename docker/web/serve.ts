import { createRuntimeFetch } from './request-context.ts'
import { createStaticAssetFetch } from './static-assets.ts'
import { createLiveWebSocketRuntime } from '../../web/dist/server/realtimeWebSocket.js'
import { readDeploymentEnvironmentVariable } from '../../web/src/lib/Environment/deployment-environment.ts'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const { default: application, initializeProductionRuntime } =
    await import('../../web/dist/server/server.js')

const port = Number.parseInt(process.env.PORT ?? '3000', 10)
const hostname = process.env.HOST ?? '0.0.0.0'
const managementSocket =
    process.env.RENTNERPROXY_MANAGEMENT_SOCKET === '1'
        ? '/run/rentnerproxy/management/web/web.sock'
        : undefined
const clientRoot = fileURLToPath(new URL('../../web/dist/client/', import.meta.url))

if (
    (!managementSocket && (!Number.isInteger(port) || port < 1 || port > 65_535)) ||
    !application?.fetch
) {
    process.exit(1)
}

await initializeProductionRuntime()

if (managementSocket) {
    const previous = await lstat(managementSocket).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
    })
    if (previous) {
        if (!previous.isSocket() || previous.uid !== process.getuid?.())
            throw new Error('Unsafe management web socket')
        await unlink(managementSocket)
    }
}

const runtimeFetch = createRuntimeFetch(application, managementSocket !== undefined)
const live = createLiveWebSocketRuntime({
    allowedOrigin: readDeploymentEnvironmentVariable('PUBLIC_ORIGIN') ?? 'http://localhost:5173',
    readSnapshot: (request) => application.fetch(request),
})
const staticAssetFetch = createStaticAssetFetch(clientRoot, runtimeFetch)
const server = Bun.serve({
    ...(managementSocket ? { unix: managementSocket } : { hostname, port }),

    maxRequestBodySize: 12 * 1024 * 1024,
    websocket: live.websocket,
    fetch: async (request, bunServer) => {
        if (
            request.method === 'GET' &&
            /^\/api\/admin\/backups\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/download$/u.test(
                new URL(request.url).pathname,
            )
        )
            bunServer.timeout(request, 0)
        const result = await live.handle(request, bunServer)
        if (result.handled) return result.response
        return staticAssetFetch(request, bunServer)
    },
})

if (managementSocket) await chmod(managementSocket, 0o660)

let shuttingDown = false

/** Coalesce termination, settle HTTP and worker drains, and exit nonzero on any failed drain or the forced shutdown deadline. */
async function shutdown(): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true

    const forceExit = setTimeout(() => process.exit(1), 18_000)
    try {
        const pending: Array<Promise<void>> = []
        process.emit('rentnerproxy:shutdown', pending)
        pending.push(live.shutdown())
        const outcomes = await Promise.allSettled([server.stop(false), ...pending])
        const failed = outcomes.some((outcome) => outcome.status === 'rejected')
        if (failed) console.warn('[web] shutdown did not drain')
        process.exitCode = failed ? 1 : 0
    } catch {
        console.warn('[web] shutdown did not drain')
        process.exitCode = 1
    } finally {
        clearTimeout(forceExit)
        process.exit()
    }
}

process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())
