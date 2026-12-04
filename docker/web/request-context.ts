import type { RuntimeApplication, PeerAddressProvider } from './Types/request-context.types.ts'
import { isIP } from 'node:net'

export function createRuntimeFetch(application: RuntimeApplication, managementSocket = false) {
    return (request: Request, server: PeerAddressProvider): Response | Promise<Response> => {
        // The permissioned socket only accepts the ingress process, which replaces this header.
        const address = managementSocket
            ? request.headers.get('x-rentnerproxy-management-peer')
            : server.requestIP(request)?.address

        Object.defineProperty(request, 'ip', {
            configurable: false,
            enumerable: false,
            value: address && isIP(address) ? address : undefined,
            writable: false,
        })

        return application.fetch(request)
    }
}
