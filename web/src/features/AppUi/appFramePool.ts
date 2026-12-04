import type { AppUiSlot, AppUiSummary } from '@/lib/AppUi/contract.ts'
import { appPageRoute, isAppUiRouteAllowed } from '@/lib/AppUi/page-access.ts'
import {
    createRemoteUiStore,
    type RemoteUiEvent,
    type RemoteUiStore,
} from '@/lib/AppUi/remote-tree.ts'
import type { AppUiRemoteEventDetail } from '@/lib/AppUi/session.ts'

/*
 * App frames the platform opens before they are shown. When the user points at an app's row
 * action or column, its frame starts hidden; the dialog that opens next shows that frame, which
 * has loaded, connected and asked for its data by then. A frame nobody shows closes soon, and a
 * shown frame closes with its view, so every opened dialog starts the app fresh.
 */

/** How long a frame opened ahead of a click waits for its view. */
const PREWARMED_FRAME_TTL_MS = 20_000
/** Frames opened ahead of a click at the same time; the oldest one closes for a new one. */
const MAX_PREWARMED_FRAMES = 3

/** What an app frame is opened for. Frames for the same request show the same document. */
export interface AppFrameRequest {
    readonly app: AppUiSummary
    readonly sessionId: string
    readonly slot: AppUiSlot | undefined
    readonly hostId: string | undefined
    readonly hostActionId?: string | undefined
    readonly route: string
}

export type PooledFrameState =
    | { readonly phase: 'opening' }
    | { readonly phase: 'open'; readonly rendering: 'remote' | 'frame' }
    | { readonly phase: 'ended'; readonly reason: 'disconnected' | 'revoked' }

/** The view showing a frame: the route it shows and where the app's navigation goes. */
export interface PooledFrameView {
    readonly route: string
    readonly onNavigate: (route: string) => void
}

/** The open bridge of a frame, once its document is bound. */
export interface PooledFrameConnection {
    readonly sendContext: (context: {
        theme: 'light' | 'dark'
        locale: string
        route: string
        permissionKeys: readonly string[]
    }) => void
    readonly sendRemoteEvent: (
        node: string,
        event: RemoteUiEvent,
        detail: AppUiRemoteEventDetail,
    ) => void
}

export interface PooledFrame {
    readonly request: AppFrameRequest
    readonly nonce: string
    readonly store: RemoteUiStore
    readonly state: () => PooledFrameState
    readonly subscribe: (listener: () => void) => () => void
    /** The view that shows this frame; null while it waits for one. */
    readonly view: () => PooledFrameView | null
    readonly connection: () => PooledFrameConnection | null
}

type Entry = PooledFrame & {
    readonly requestKey: string
    current: PooledFrameState
    viewRef: { readonly current: PooledFrameView } | null
    bridge: PooledFrameConnection | null
    timer: ReturnType<typeof setTimeout> | undefined
    readonly listeners: Set<() => void>
}

const opening: PooledFrameState = { phase: 'opening' }

export function appFramePermissionScope({ permissionKeys }: Pick<AppUiSummary, 'permissionKeys'>) {
    return [...new Set(permissionKeys)].toSorted().join(' ')
}

/**
 * One key per document, including the permissions it starts with and the surface it was opened for.
 */
export function appFrameKey({
    sessionId,
    app,
    slot,
    hostId,
    hostActionId,
    route,
}: AppFrameRequest) {
    return JSON.stringify([
        sessionId,
        app.installationId,
        app.generation,
        appFramePermissionScope(app),
        slot ?? null,
        hostId ?? null,
        hostActionId ?? null,
        route,
    ])
}

function appKey({
    installationId,
    generation,
}: Pick<AppUiSummary, 'installationId' | 'generation'>) {
    return `${installationId}:${generation}`
}

function allowsFrame(entry: Entry, app: AppUiSummary): boolean {
    const { hostActionId, route, slot } = entry.request
    const visibleRoute = entry.view()?.route ?? route
    if (
        !isAppUiRouteAllowed(app, route, hostActionId) ||
        !isAppUiRouteAllowed(app, visibleRoute, hostActionId)
    )
        return false
    if (hostActionId !== undefined) {
        const action = app.hostActions.find(({ id }) => id === hostActionId)
        return action !== undefined && (entry.viewRef !== null || action.route === route)
    }
    if (slot === 'navigation' || slot === 'search')
        return appPageRoute(app, visibleRoute, slot === 'search' ? slot : undefined) !== undefined
    return slot === undefined || app.slots.includes(slot)
}

export function createAppFramePool({
    ttlMs = PREWARMED_FRAME_TTL_MS,
    maxWaiting = MAX_PREWARMED_FRAMES,
}: { readonly ttlMs?: number; readonly maxWaiting?: number } = {}) {
    const entries = new Map<string, Entry>()
    const listeners = new Set<() => void>()
    // App generations that answered with their own document, which the pool cannot show.
    const ownDocuments = new Set<string>()
    let frames: readonly PooledFrame[] = []

    function changed() {
        frames = [...entries.values()]
        for (const listener of listeners) listener()
    }

    function stopTimer(entry: Entry) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.timer = undefined
    }

    function close(entry: Entry, revoked = false) {
        if (entries.get(entry.nonce) !== entry) return
        stopTimer(entry)
        entries.delete(entry.nonce)
        entry.viewRef = null
        entry.bridge = null
        if (revoked) {
            entry.current = { phase: 'ended', reason: 'revoked' }
            for (const listener of entry.listeners) listener()
        }
        changed()
    }

    function create(request: AppFrameRequest): Entry {
        const entry: Entry = {
            request,
            requestKey: appFrameKey(request),
            nonce: crypto.randomUUID(),
            store: createRemoteUiStore(),
            current: opening,
            viewRef: null,
            bridge: null,
            timer: undefined,
            listeners: new Set(),
            state: () => entry.current,
            subscribe(listener) {
                entry.listeners.add(listener)
                return () => entry.listeners.delete(listener)
            },
            view: () => entry.viewRef?.current ?? null,
            connection: () => entry.bridge,
        }
        entries.set(entry.nonce, entry)
        changed()
        return entry
    }

    function find(request: AppFrameRequest) {
        const key = appFrameKey(request)
        return [...entries.values()].find((entry) => entry.requestKey === key)
    }

    function entryOf(frame: PooledFrame) {
        const entry = entries.get(frame.nonce)
        return entry === frame ? entry : undefined
    }

    return {
        /** The frames the host keeps open, shown or not, as a stable snapshot. */
        frames: () => frames,
        subscribe(listener: () => void) {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },

        /** Whether this app generation draws its own document; it opens with its view instead. */
        rendersOwnDocument: (app: Pick<AppUiSummary, 'installationId' | 'generation'>) =>
            ownDocuments.has(appKey(app)),

        /** Starts the frame for a request the user is about to open. */
        prewarm(request: AppFrameRequest) {
            if (ownDocuments.has(appKey(request.app))) return
            const existing = find(request)
            if (existing?.viewRef) return
            if (existing && existing.current.phase !== 'ended') {
                // Pointing at it again keeps it for another while.
                stopTimer(existing)
                existing.timer = setTimeout(() => close(existing), ttlMs)
                return
            }
            if (existing) close(existing)
            const waiting = [...entries.values()].filter((entry) => !entry.viewRef)
            for (const stale of waiting.slice(0, Math.max(0, waiting.length - maxWaiting + 1)))
                close(stale)
            const entry = create(request)
            entry.timer = setTimeout(() => close(entry), ttlMs)
        },

        /**
         * The frame a view shows: the frame opened ahead for the same request, the view's own
         * frame again right after it let go (React's development remount does that), or a new one.
         */
        adopt(request: AppFrameRequest, view: { readonly current: PooledFrameView }): PooledFrame {
            const existing = find(request)
            if (existing && existing.current.phase !== 'ended') {
                const waiting = !existing.viewRef
                const returning = existing.viewRef === view && existing.timer !== undefined
                if (waiting || returning) {
                    stopTimer(existing)
                    existing.viewRef = view
                    return existing
                }
            }
            // An ended frame is replaced; a frame another view shows stays with that view.
            if (existing && existing.current.phase === 'ended' && existing.viewRef === null)
                close(existing)
            const entry = create(request)
            entry.viewRef = view
            return entry
        },

        /** The view is gone: its frame closes, unless the same view takes it back right away. */
        release(frame: PooledFrame) {
            const entry = entryOf(frame)
            if (!entry) return
            stopTimer(entry)
            entry.timer = setTimeout(() => close(entry), 0)
        },

        /** The frame's document reports what it renders, or that it ended. */
        update(frame: PooledFrame, state: PooledFrameState) {
            const entry = entryOf(frame)
            if (!entry) return
            if (state.phase === 'open' && state.rendering === 'frame')
                ownDocuments.add(appKey(entry.request.app))
            entry.current = state
            for (const listener of entry.listeners) listener()
            // A frame nobody shows yet and that ended is of no use anymore.
            if (state.phase === 'ended' && !entry.viewRef) close(entry)
        },

        /** The frame's document bound its bridge, or lost it. */
        connect(frame: PooledFrame, bridge: PooledFrameConnection | null) {
            const entry = entryOf(frame)
            if (entry) entry.bridge = bridge
        },

        /** Retires frames from other sessions and checks app access when inventory is available. */
        prune(sessionId: string | null, apps: readonly AppUiSummary[] | undefined) {
            const inventory = apps && new Map(apps.map((app) => [appKey(app), app]))
            for (const entry of entries.values()) {
                if (entry.request.sessionId !== sessionId) {
                    close(entry, true)
                    continue
                }
                if (!inventory) continue
                const app = inventory.get(appKey(entry.request.app))
                if (
                    !app ||
                    appFramePermissionScope(entry.request.app) !== appFramePermissionScope(app) ||
                    !allowsFrame(entry, app)
                )
                    close(entry, true)
            }
        },

        /** Closes every frame, for example when the session ends. */
        closeAll() {
            for (const entry of entries.values()) close(entry)
        },
    }
}

export type AppFramePool = ReturnType<typeof createAppFramePool>
