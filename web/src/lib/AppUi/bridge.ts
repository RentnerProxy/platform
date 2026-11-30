import { uiKitLimits } from '@rentnerproxy/app-contracts'
import { z } from 'zod'

import type { AppUiPayload, AppUiSummary } from './contract.ts'

const recordId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
const generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
const binding = { installId: recordId, installationGeneration: generation, generation }
const maxPayloadBytes = 1_048_576
const maxPayloadDepth = 64
// A remote batch may carry a whole first tree. Each node nests an object and its children array,
// and a record adds the batch array, the record tuple and nested property values.
const maxRemoteBatchBytes = 4 * 1_048_576
const maxRemoteBatchDepth = 2 * uiKitLimits.depth + 16

// Check the structured clone before reading it as JSON or recursively parsing it.
function isWireJson(value: unknown, maxBytes: number, maxDepth: number): boolean {
    let budget = maxBytes
    const visited = new Set<object>()
    const inspect = (member: unknown, depth: number): boolean => {
        budget -= 1
        if (budget < 0) return false
        if (member === null || typeof member === 'boolean') return true
        if (typeof member === 'number') return Math.abs(member) <= Number.MAX_SAFE_INTEGER
        if (typeof member === 'string') {
            budget -= member.length
            return budget >= 0 && !/\p{Cs}/u.test(member)
        }
        if (typeof member !== 'object' || depth >= maxDepth || visited.has(member)) return false

        visited.add(member)
        if (Array.isArray(member)) {
            for (const item of member as unknown[]) {
                if (!inspect(item, depth + 1)) return false
            }
        } else {
            if (Object.getPrototypeOf(member) !== Object.prototype) return false
            const record = member as Record<string, unknown>
            for (const key in record) {
                if (!Object.hasOwn(record, key)) continue
                if (!inspect(key, depth + 1) || !inspect(record[key], depth + 1)) return false
            }
        }
        visited.delete(member)
        return true
    }

    return inspect(value, 0) && new TextEncoder().encode(JSON.stringify(value)).length <= maxBytes
}

export function isAppUiPayload(value: unknown): value is AppUiPayload {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        isWireJson(value, maxPayloadBytes, maxPayloadDepth)
    )
}

/** A bounded batch of plain JSON records; the remote tree checks each record against the contract. */
function isRemoteBatch(value: unknown): value is readonly unknown[] {
    return (
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= uiKitLimits.recordsPerMessage &&
        isWireJson(value, maxRemoteBatchBytes, maxRemoteBatchDepth)
    )
}

const toastHeading = z.string().regex(/^[^\p{Cc}\p{Cs}]{1,120}$/u)
const toastText = z.string().regex(/^[^\p{Cc}\p{Cs}]{1,500}$/u)

export const appUiReady = z.strictObject({
    type: z.literal('runtime:ready'),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
})

// App-to-host messages from the Marketplace App UI bridge v1.
export const appUiMessage = z.discriminatedUnion('type', [
    // UI bridge 1.3.0 adds `rendering`; a host ignores it for apps on older bridges.
    z.strictObject({
        type: z.literal('connected'),
        ...binding,
        rendering: z.enum(['frame', 'remote']).optional(),
    }),
    z.strictObject({ type: z.literal('navigate'), ...binding, route: recordId }),
    z.strictObject({
        type: z.literal('dialog'),
        ...binding,
        requestId: recordId,
        dialogId: recordId,
    }),
    z.strictObject({
        type: z.literal('apiRequest'),
        ...binding,
        requestId: recordId,
        operationId: recordId,
        idempotencyKey: recordId,
        payload: z.custom<AppUiPayload>(isAppUiPayload),
    }),
    z.strictObject({
        type: z.literal('remote:mutate'),
        ...binding,
        records: z.custom<readonly unknown[]>(isRemoteBatch),
    }),
    z.strictObject({
        type: z.literal('toast'),
        ...binding,
        tone: z.enum(['success', 'error', 'info', 'warning']),
        heading: toastHeading.optional(),
        text: toastText,
    }),
])

export type AppUiRendering = 'frame' | 'remote'
export type AppUiToast = Extract<z.infer<typeof appUiMessage>, { type: 'toast' }>
export type AppUiApiRequest = Extract<z.infer<typeof appUiMessage>, { type: 'apiRequest' }>
export type AppUiDialogRequest = Extract<z.infer<typeof appUiMessage>, { type: 'dialog' }>

export function appUiDefaultRoute(app: Pick<AppUiSummary, 'routes'>) {
    return app.routes.includes('overview') ? 'overview' : (app.routes[0] ?? 'overview')
}
