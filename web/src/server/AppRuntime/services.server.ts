import '@tanstack/react-start/server-only'

import { sql } from 'drizzle-orm'
import { setTimeout as delay } from 'node:timers/promises'
import type { z } from 'zod'

import {
    APP_DOCKER_CONNECTION_ID,
    APP_DOCKER_INVENTORY_CAPABILITY,
} from '@/config/docker-discovery.config.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import {
    executeLegacyHandoffInTransaction,
    parseLegacyHandoffRequest,
} from '@/server/LegacyHandoff/app-api.server.ts'
import { signalLegacyFeatureOwnership } from '@/server/LegacyHandoff/ownership-signal.server.ts'
import { legacyFeatureHandoffSources } from '@/server/LegacyHandoff/sources.server.ts'
import type { LegacyFeatureHandoffSources } from '@/server/LegacyHandoff/Types/legacy-handoff-api.types.ts'
import {
    isAppRuntimeAuthorized,
    readAppRuntimeContextInTransaction,
    readAppRuntimeProviderInTransaction,
    readAppRuntimeSecretInTransaction,
    requireAppRuntimeAuthorization,
    resolveAppRuntimePrincipalInTransaction,
} from './authority.server.ts'
import {
    appAuditEvent,
    appAuthorizationRequest,
    appIncidentChange,
    appNotification,
    appProxyHostChange,
    appProxyHostQuery,
    appRpcLimits,
    appUpstreamProbe,
    appUpstreamProbeBatch,
} from './contract.ts'
import { readGrantedAppDockerInventory } from './docker-inventory.server.ts'
import {
    applyDiscoverySelection,
    discoveryPlanInTransaction,
    discoveryScanInTransaction,
    discoverySelection,
} from './discovery-control.server.ts'
import { replayAppRuntimeEventsInTransaction } from './events.server.ts'
import {
    appHostUpstreamQuery,
    listAppProxyHosts,
    probeAppProxyUpstream,
    readAppHostUpstreamInTransaction,
} from './hosts.server.ts'
import { probeAppProxyUpstreams } from './upstream-probes.server.ts'
import { setAppRuntimeIncidentInTransaction } from './incidents.server.ts'
import { recordAppRuntimeMessageInTransaction } from './messages.server.ts'
import {
    cancelAppOperation,
    getAppOperation,
    updateAppOwnedProxyHost,
} from './operations.server.ts'
import { AppRuntimeProblem } from './problem.ts'
import { AppRuntimeAuthorityError, type AppRuntimeEvent } from './Types/authority.types.ts'
import type { AppRuntimeCall } from './Types/gateway.types.ts'

const authorityProblems = {
    unauthorized: new AppRuntimeProblem(
        401,
        'unauthorized',
        'App authority has expired or is invalid.',
    ),
    // Retryable: the SDK clients repeat a 503 read or keyed change, and activation follows readiness.
    preparing: new AppRuntimeProblem(
        503,
        'generationPreparing',
        'App generation is not active yet.',
    ),
    forbidden: new AppRuntimeProblem(
        403,
        'scopeDenied',
        'App operation is outside the current grant.',
    ),
    not_found: new AppRuntimeProblem(404, 'notFound', 'App resource is unavailable.'),
    conflict: new AppRuntimeProblem(409, 'conflict', 'App operation conflicts with current state.'),
    cursor_expired: new AppRuntimeProblem(
        410,
        'cursorExpired',
        'Resynchronize authorized app state.',
    ),
    invalid_input: new AppRuntimeProblem(400, 'invalidRequest', 'Invalid App API request.'),
} as const

export function parseAppInput<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw authorityProblems.invalid_input
    return parsed.data
}

export async function withAppRuntimeErrors<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run()
    } catch (error) {
        if (error instanceof AppRuntimeAuthorityError) throw authorityProblems[error.code]
        throw error
    }
}

export function appRuntimeTransaction<T>(
    signal: AbortSignal,
    run: (transaction: AuthTransaction) => Promise<T>,
    options?: Parameters<ReturnType<typeof getAuthDatabase>['transaction']>[1],
): Promise<T> {
    signal.throwIfAborted()
    return getAuthDatabase().transaction(async (transaction) => {
        signal.throwIfAborted()
        const budget = appRpcLimits.requestMs + 'ms'
        await transaction.execute(sql`select set_config('transaction_timeout', ${budget}, true),
            set_config('statement_timeout', ${budget}, true),
            set_config('lock_timeout', '2000ms', true)`)
        signal.throwIfAborted()
        const result = await run(transaction)
        signal.throwIfAborted()
        return result
    }, options)
}

function json(body: unknown, status = 200): Response {
    return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

function required(value: string | undefined): string {
    if (value === undefined) throw authorityProblems.invalid_input
    return value
}

async function subscribe(call: AppRuntimeCall): Promise<Response> {
    const disconnect = new AbortController()
    const keepAlive = AbortSignal.any([call.streamSignal, disconnect.signal])
    let cursor = call.cursor
    const encoder = new TextEncoder()
    function enqueueEvents(
        controller: ReadableStreamDefaultController<Uint8Array>,
        events: readonly AppRuntimeEvent[],
    ): boolean {
        if (events.length === 0) return false
        const batch = events.map(
            (event) => 'id: ' + event.cursor + '\ndata: ' + JSON.stringify(event) + '\n\n',
        )
        controller.enqueue(encoder.encode(batch.join('')))
        return true
    }

    async function pull(controller: ReadableStreamDefaultController<Uint8Array>) {
        try {
            if (keepAlive.aborted) return controller.close()
            for (let poll = 0; poll < 5; poll += 1) {
                const signal = AbortSignal.any([
                    keepAlive,
                    AbortSignal.timeout(appRpcLimits.requestMs),
                ])
                // oxlint-disable-next-line no-await-in-loop -- Each poll resumes at the latest durable cursor.
                const sent = await appRuntimeTransaction(signal, async (transaction) => {
                    const page = await replayAppRuntimeEventsInTransaction(
                        transaction,
                        call.credentials,
                        cursor,
                    )
                    signal.throwIfAborted()
                    cursor = page.cursor
                    return enqueueEvents(controller, page.events)
                })
                if (sent) return
                // oxlint-disable-next-line no-await-in-loop -- Bound idle polling without concurrent transactions.
                await delay(1_000, undefined, { signal: keepAlive })
            }
            controller.enqueue(encoder.encode(': keepalive\n\n'))
        } catch {
            if (!disconnect.signal.aborted) controller.close()
        }
    }

    const stream = await appRuntimeTransaction(call.signal, async (transaction) => {
        const initialPage = await replayAppRuntimeEventsInTransaction(
            transaction,
            call.credentials,
            cursor,
        )
        call.signal.throwIfAborted()
        cursor = initialPage.cursor
        return new ReadableStream<Uint8Array>({
            start(controller) {
                // Commit this delivery while the initial authority and sequence locks are held.
                controller.enqueue(encoder.encode(': connected\n\n'))
                enqueueEvents(controller, initialPage.events)
            },
            pull,
            cancel() {
                disconnect.abort()
            },
        })
    })
    return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
    })
}

export function executeAppRuntimeCall(
    call: AppRuntimeCall,
    handoffSources: LegacyFeatureHandoffSources = legacyFeatureHandoffSources,
): Promise<Response> {
    const { credentials, body, resourceId, idempotencyKey, signal, requestId } = call
    const transact = <T>(run: (transaction: AuthTransaction) => Promise<T>) =>
        appRuntimeTransaction(signal, run)
    return withAppRuntimeErrors(async () => {
        switch (call.operation) {
            case 'context':
                return transact(async (transaction) => {
                    if (credentials.delegation !== undefined)
                        await resolveAppRuntimePrincipalInTransaction(transaction, credentials)
                    return json(
                        await readAppRuntimeContextInTransaction(transaction, credentials.identity),
                    )
                })
            case 'authorization': {
                const input = parseAppInput(appAuthorizationRequest, body)
                return transact(async (transaction) => {
                    const principal = await resolveAppRuntimePrincipalInTransaction(
                        transaction,
                        credentials,
                    )
                    return json({
                        allowed: isAppRuntimeAuthorized(
                            principal,
                            input.capability,
                            input.resourceId,
                        ),
                    })
                })
            }
            case 'discoveryObservations':
                return transact(async (transaction) =>
                    json(
                        await discoveryPlanInTransaction(
                            transaction,
                            credentials,
                            signal,
                            'observations',
                        ),
                    ),
                )
            case 'discoveryPlan':
                return transact(async (transaction) =>
                    json(await discoveryPlanInTransaction(transaction, credentials, signal)),
                )
            case 'discoveryScanBindings':
            case 'discoveryScan':
                return transact(async (transaction) =>
                    json(
                        await discoveryScanInTransaction(
                            transaction,
                            credentials,
                            signal,
                            call.operation === 'discoveryScanBindings' ? 'bindings' : 'scan',
                        ),
                    ),
                )
            case 'discoveryReconcile':
            case 'discoveryApply':
                return json(
                    await applyDiscoverySelection(
                        credentials,
                        parseAppInput(discoverySelection, body),
                        signal,
                        appRuntimeTransaction,
                        call.operation === 'discoveryReconcile' ? 'scan' : 'plan',
                    ),
                )
            case 'dockerInventory':
                return json(
                    await readGrantedAppDockerInventory(
                        () =>
                            transact(async (transaction) => {
                                const principal = await resolveAppRuntimePrincipalInTransaction(
                                    transaction,
                                    credentials,
                                )
                                requireAppRuntimeAuthorization(
                                    principal,
                                    APP_DOCKER_INVENTORY_CAPABILITY,
                                    APP_DOCKER_CONNECTION_ID,
                                )
                                return principal.expiresAt
                            }),
                        signal,
                    ),
                )
            case 'hostUpstream': {
                const { hostId } = parseAppInput(appHostUpstreamQuery, body)
                return transact(async (transaction) =>
                    json(await readAppHostUpstreamInTransaction(transaction, credentials, hostId)),
                )
            }
            case 'listHosts':
                return json(
                    await listAppProxyHosts(
                        credentials,
                        parseAppInput(appProxyHostQuery, body),
                        signal,
                    ),
                )
            case 'updateHost':
                return json(
                    await updateAppOwnedProxyHost(
                        credentials,
                        parseAppInput(appProxyHostChange, body),
                        required(idempotencyKey),
                        requestId,
                        signal,
                    ),
                    202,
                )
            case 'probe':
                return json(
                    await probeAppProxyUpstream(
                        credentials,
                        parseAppInput(appUpstreamProbe, body),
                        signal,
                    ),
                )
            case 'probeBatch':
                return json(
                    await probeAppProxyUpstreams(
                        credentials,
                        parseAppInput(appUpstreamProbeBatch, body),
                        signal,
                    ),
                )
            case 'notification':
            case 'audit': {
                const message =
                    call.operation === 'audit'
                        ? { kind: 'audit' as const, payload: parseAppInput(appAuditEvent, body) }
                        : {
                              kind: 'notification' as const,
                              payload: parseAppInput(appNotification, body),
                          }
                await transact((transaction) =>
                    recordAppRuntimeMessageInTransaction(
                        transaction,
                        credentials,
                        required(idempotencyKey),
                        message,
                    ),
                )
                return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
            }
            case 'setIncident': {
                const change = parseAppInput(appIncidentChange, body)
                await transact((transaction) =>
                    setAppRuntimeIncidentInTransaction(
                        transaction,
                        credentials,
                        required(resourceId),
                        required(idempotencyKey),
                        change,
                    ),
                )
                return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
            }
            case 'secret':
                return transact(async (transaction) => {
                    const principal = await resolveAppRuntimePrincipalInTransaction(
                        transaction,
                        credentials,
                    )
                    return json(
                        await readAppRuntimeSecretInTransaction(
                            transaction,
                            principal,
                            required(resourceId),
                        ),
                    )
                })
            case 'provider':
                return transact(async (transaction) => {
                    const principal = await resolveAppRuntimePrincipalInTransaction(
                        transaction,
                        credentials,
                    )
                    return json(
                        await readAppRuntimeProviderInTransaction(
                            transaction,
                            principal,
                            required(resourceId),
                        ),
                    )
                })
            case 'operation':
                return json(await getAppOperation(credentials, required(resourceId), signal))
            case 'cancelOperation':
                return json(
                    await cancelAppOperation(
                        credentials,
                        required(resourceId),
                        required(idempotencyKey),
                        requestId,
                        signal,
                    ),
                    202,
                )
            case 'events':
                return subscribe(call)
            case 'getLegacyHandoff':
            case 'beginLegacyHandoff':
            case 'readLegacyHandoffPart':
            case 'commitLegacyHandoff':
            case 'abortLegacyHandoff': {
                const request = parseLegacyHandoffRequest(
                    call.operation,
                    resourceId,
                    body,
                    idempotencyKey,
                )
                const result = await appRuntimeTransaction(
                    signal,
                    (transaction) =>
                        executeLegacyHandoffInTransaction(
                            transaction,
                            credentials,
                            request,
                            handoffSources,
                        ),
                    { isolationLevel: 'read committed' },
                )
                // The journal change is committed: built-in workers of the domain follow it now.
                if (
                    request.operation === 'beginLegacyHandoff' ||
                    request.operation === 'commitLegacyHandoff' ||
                    request.operation === 'abortLegacyHandoff'
                )
                    signalLegacyFeatureOwnership([request.domain])
                return json(result)
            }
        }
    })
}
