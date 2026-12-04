import {
    appUiMessage,
    appUiReady,
    type AppUiApiRequest,
    type AppUiDialogRequest,
    type AppUiRendering,
    type AppUiToast,
} from './bridge.ts'
import type { AppUiResult, AppUiSummary } from './contract.ts'
import type { RemoteUiEvent } from './remote-tree.ts'

type AppUiContextMessage = {
    theme: 'light' | 'dark'
    locale: string
    route: string
    permissionKeys: readonly string[]
}
export type AppUiRevocation = 'stale' | 'revoked' | 'disconnected' | 'unmounted'
type AppUiCallbacks = {
    onConnected: (rendering: AppUiRendering) => AppUiContextMessage
    onNavigate: (route: string) => void
    onDialog: (
        request: AppUiDialogRequest,
        settle: (outcome: 'confirmed' | 'cancelled') => void,
    ) => void
    onApiRequest: (request: AppUiApiRequest, signal: AbortSignal) => Promise<AppUiResult>
    /** Applies one checked batch to the drawn tree; false retires the frame. */
    onRemoteMutate: (records: readonly unknown[]) => boolean
    onToast: (toast: AppUiToast) => void
    /** Whether a toast may show now; one that may not is dropped without using the budget. */
    mayToast?: () => boolean
    onRevoked: (reason: AppUiRevocation) => void
}
export type AppUiRemoteEventDetail = Readonly<Record<string, unknown>>

const maxPendingRequests = 8
const maxInvalidMessages = 4
const maxMessagesPerWindow = 64
const messageWindowMs = 10_000
const handshakeTimeoutMs = 15_000
const requestTimeoutMs = 15_000
// Remote rendering sends a batch per update, so batches get their own, larger budget. Records are
// counted as well, because one batch may carry up to a thousand of them.
const maxRemoteBatchesPerWindow = 600
const maxRemoteRecordsPerWindow = 20_000
const maxToastsPerWindow = 3

/** Whether a negotiated `major.minor.patch` version is at least `minimum`; invalid is never. */
function atLeastVersion(version: string, minimum: string): boolean {
    const pattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u
    const actual = pattern.exec(version)?.slice(1).map(Number)
    const wanted = pattern.exec(minimum)?.slice(1).map(Number)
    if (!actual || !wanted) return false
    for (const [index, part] of wanted.entries()) {
        const difference = (actual[index] ?? 0) - part
        if (difference !== 0) return difference > 0
    }
    return true
}

/** Whether the app's negotiated UI bridge lets it draw through the platform's UI kit. */
export function supportsRemoteRendering(app: Pick<AppUiSummary, 'uiBridgeVersion'>) {
    return atLeastVersion(app.uiBridgeVersion, '1.3.0')
}

/** A fixed-window counter; `take` reports whether the window still has room for `amount`. */
function windowBudget(limit: number) {
    let used = 0
    let started = performance.now()
    return {
        take(amount = 1) {
            if (performance.now() - started >= messageWindowMs) {
                started = performance.now()
                used = 0
            }
            used += amount
            return used <= limit
        },
    }
}

function bridgeProblem(
    requestId: string,
    status: number,
    code: string,
    title: string,
): AppUiResult {
    return {
        ok: false,
        problem: { requestId, status, code, title, type: 'urn:rentnerproxy:problem:' + code },
    }
}

export function bindAppUiFrame(
    frame: HTMLIFrameElement,
    nonce: string,
    app: AppUiSummary,
    callbacks: AppUiCallbacks,
) {
    const binding = {
        installId: app.installationId,
        installationGeneration: app.generation,
        generation: 1,
    }
    // An app on UI bridge 1.2.0 or newer always gets `permissionKeys`, empty when the user holds
    // none. The strict validators of older bridges reject unknown members, so they never do.
    const sendsPermissionKeys = atLeastVersion(app.uiBridgeVersion, '1.2.0')
    const uiKitBridge = supportsRemoteRendering(app)
    const expectedWindow = frame.contentWindow
    const pending = new Set<string>()
    const sessionAbort = new AbortController()
    let controlPort: MessagePort | undefined
    let sessionPort: MessagePort | undefined
    let closed = false
    let connected = false
    let rendering: AppUiRendering = 'frame'
    let loaded = false
    let invalidMessages = 0
    const messages = windowBudget(maxMessagesPerWindow)
    const remoteBatches = windowBudget(maxRemoteBatchesPerWindow)
    const remoteRecords = windowBudget(maxRemoteRecordsPerWindow)
    const toasts = windowBudget(maxToastsPerWindow)

    function revoke(reason: AppUiRevocation) {
        if (closed) return
        closed = true
        window.clearTimeout(handshakeTimeout)
        window.removeEventListener('message', receiveReady)
        frame.removeEventListener('load', receiveLoad)
        controlPort?.close()
        sessionPort?.close()
        sessionAbort.abort()
        pending.clear()
        callbacks.onRevoked(reason)
    }

    function receiveLoad() {
        if (loaded) {
            revoke('disconnected')
            return
        }
        loaded = true
        bootstrap()
    }

    function sendContext({ permissionKeys, ...context }: AppUiContextMessage) {
        if (!closed && connected) {
            sessionPort?.postMessage(
                {
                    type: 'context',
                    ...binding,
                    ...context,
                    ...(sendsPermissionKeys && {
                        permissionKeys: [...new Set(permissionKeys)].toSorted(),
                    }),
                    ready: true,
                },
                [],
            )
        }
    }

    function sendRemoteEvent(node: string, event: RemoteUiEvent, detail: AppUiRemoteEventDetail) {
        if (closed || !connected || rendering !== 'remote') return
        sessionPort?.postMessage({ type: 'remote:event', ...binding, node, event, detail }, [])
    }

    function sendApiResult(requestId: string, result: AppUiResult) {
        if (closed) return
        sessionPort?.postMessage({ type: 'apiResult', ...binding, requestId, result }, [])
        if (result.ok) return
        const { code, status } = result.problem
        if (code === 'staleGeneration' && status === 409) revoke('stale')
        if (code === 'frameRevoked' && status === 401) revoke('revoked')
    }

    async function dispatchApiRequest(request: AppUiApiRequest) {
        const { requestId } = request
        if (pending.has(requestId)) return
        if (pending.size >= maxPendingRequests) {
            sendApiResult(
                requestId,
                bridgeProblem(requestId, 429, 'rateLimited', 'Too many pending requests'),
            )
            return
        }

        pending.add(requestId)
        try {
            const signal = AbortSignal.any([
                sessionAbort.signal,
                AbortSignal.timeout(requestTimeoutMs),
            ])
            sendApiResult(requestId, await callbacks.onApiRequest(request, signal))
        } catch {
            sendApiResult(
                requestId,
                bridgeProblem(requestId, 502, 'unavailable', 'App request could not be completed'),
            )
        } finally {
            pending.delete(requestId)
        }
    }

    function rejectMessage() {
        invalidMessages += 1
        if (invalidMessages >= maxInvalidMessages) revoke('disconnected')
    }

    function receiveSession(event: MessageEvent<unknown>) {
        for (const transferred of event.ports) transferred.close()
        if (closed) return
        if (event.ports.length !== 0 || !event.data || typeof event.data !== 'object') {
            rejectMessage()
            return
        }

        const data = event.data as Record<string, unknown>
        const { type } = data
        // Ignore messages that do not apply to the current bridge lifecycle before validation.
        if (!connected && type !== 'connected') return
        if (connected && type === 'connected') return
        if (type === 'remote:mutate' && rendering !== 'remote') return
        if (type === 'toast' && (!uiKitBridge || callbacks.mayToast?.() === false)) return

        if (
            data.installId !== binding.installId ||
            data.installationGeneration !== binding.installationGeneration ||
            data.generation !== binding.generation
        ) {
            rejectMessage()
            return
        }

        const parsed = appUiMessage.safeParse(data)
        if (!parsed.success) {
            rejectMessage()
            return
        }
        const message = parsed.data
        const budget = message.type === 'remote:mutate' ? remoteBatches : messages
        if (!budget.take()) {
            revoke('disconnected')
            return
        }

        if (message.type === 'connected') {
            connected = true
            rendering = uiKitBridge && message.rendering === 'remote' ? 'remote' : 'frame'
            window.clearTimeout(handshakeTimeout)
            sendContext(callbacks.onConnected(rendering))
            return
        }

        switch (message.type) {
            case 'navigate':
                if (app.routes.includes(message.route)) callbacks.onNavigate(message.route)
                break
            case 'dialog':
                if (!app.dialogs.includes(message.dialogId) || pending.has(message.requestId))
                    return
                if (pending.size >= maxPendingRequests) {
                    sessionPort?.postMessage(
                        {
                            type: 'dialogResult',
                            ...binding,
                            requestId: message.requestId,
                            outcome: 'cancelled',
                        },
                        [],
                    )
                    return
                }
                pending.add(message.requestId)
                callbacks.onDialog(message, (outcome) => {
                    if (!closed && pending.delete(message.requestId)) {
                        sessionPort?.postMessage(
                            {
                                type: 'dialogResult',
                                ...binding,
                                requestId: message.requestId,
                                outcome,
                            },
                            [],
                        )
                    }
                })
                break
            case 'apiRequest':
                void dispatchApiRequest(message).catch(() => revoke('disconnected'))
                break
            case 'remote:mutate':
                if (
                    !remoteRecords.take(message.records.length) ||
                    !callbacks.onRemoteMutate(message.records)
                )
                    revoke('disconnected')
                break
            case 'toast':
                if (toasts.take()) callbacks.onToast(message)
                break
        }
    }

    function receiveReady(event: MessageEvent<unknown>) {
        if (!expectedWindow || event.source !== expectedWindow || event.origin !== 'null') return
        const [transferred] = event.ports
        const parsed = appUiReady.safeParse(event.data)
        if (
            closed ||
            controlPort ||
            !parsed.success ||
            parsed.data.nonce !== nonce ||
            !transferred ||
            event.ports.length !== 1
        ) {
            for (const port of event.ports) port.close()
            return
        }

        window.removeEventListener('message', receiveReady)
        controlPort = transferred
        controlPort.addEventListener('message', (message) => {
            for (const extra of message.ports) extra.close()
            revoke('disconnected')
        })
        controlPort.addEventListener('messageerror', () => revoke('disconnected'))
        controlPort.start()
        bootstrap()
    }

    function bootstrap() {
        // A posted ready message can outlive its document. Wait for load before asking
        // the owner of that document's private port to acknowledge a session.
        if (closed || !loaded || !controlPort || sessionPort) return
        const channel = new MessageChannel()
        sessionPort = channel.port1
        sessionPort.addEventListener('message', receiveSession)
        sessionPort.addEventListener('messageerror', () => revoke('disconnected'))
        sessionPort.start()
        controlPort.postMessage({ type: 'runtime:bootstrap', bridgeVersion: '1.0.0', ...binding }, [
            channel.port2,
        ])
    }

    const handshakeTimeout = window.setTimeout(() => revoke('disconnected'), handshakeTimeoutMs)
    window.addEventListener('message', receiveReady)
    frame.addEventListener('load', receiveLoad)

    return { sendContext, sendRemoteEvent, close: () => revoke('unmounted') }
}
