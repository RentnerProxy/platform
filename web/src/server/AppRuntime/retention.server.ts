import '@tanstack/react-start/server-only'

import { sql } from 'drizzle-orm'
import { withBackgroundDatabaseContext } from '@/db/background-admission.ts'
import { getAuthDatabase } from '@/server/Auth/Core/database.server.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import { APP_MESSAGE_RETENTION_MS } from './messages.server.ts'

const batchSize = 256
const intervalMs = 60 * 60 * 1_000
const catchUpMs = 5_000

/** Record an upper bound on the completion time of legacy rows before applying retention. */
export async function collectAppRuntimeHistory(transaction: AuthTransaction, now: Date) {
    const expiresBefore = new Date(now.getTime() - APP_MESSAGE_RETENTION_MS)
    const [counts] = await transaction.execute<{
        observedOperations: number
        removedOperations: number
        observedGenerations: number
        removedGenerations: number
    }>(sql`
        with observed_operations as (
            update rentnerproxy.app_runtime_operations as operation
            set history_updated_at = ${now}
            where operation.id in (
                select o.id from rentnerproxy.app_runtime_operations o
                where o.status in ('cancelled', 'succeeded', 'failed') and o.history_updated_at is null
                order by o.id limit ${batchSize} for update skip locked
            ) returning 1
        ), removed_operations as (
            delete from rentnerproxy.app_runtime_operations as operation
            where operation.id in (
                -- Replay holds an installation share lock. Lock only the installations of this
                -- batch, and skip an operation being extended by a newly admitted cancel receipt.
                select o.id from rentnerproxy.app_runtime_installations i
                join rentnerproxy.app_runtime_operations o on o.installation_id = i.id
                where o.status in ('cancelled', 'succeeded', 'failed') and o.history_updated_at < ${expiresBefore}
                order by o.history_updated_at, o.id limit ${batchSize} for update of i, o skip locked
            ) returning 1
        ), observed_generations as (
            update rentnerproxy.app_runtime_generations as generation
            set retired_at = ${now}
            where (generation.installation_id, generation.generation) in (
                select g.installation_id, g.generation from rentnerproxy.app_runtime_generations g
                where g.state = 'revoked' and g.retired_at is null
                order by g.installation_id, g.generation limit ${batchSize} for update skip locked
            ) returning 1
        ), removed_generations as (
            delete from rentnerproxy.app_runtime_generations as generation
            where (generation.installation_id, generation.generation) in (
                select g.installation_id, g.generation from rentnerproxy.app_runtime_generations g
                where g.state = 'revoked' and g.retired_at < ${expiresBefore}
                  -- The newest row is the generation fence, even after uninstall or revoke.
                  and exists (
                      select 1 from rentnerproxy.app_runtime_generations newer
                      where newer.installation_id = g.installation_id and newer.generation > g.generation
                  )
                  and not exists (
                      select 1 from rentnerproxy.app_runtime_delegations d
                      where d.installation_id = g.installation_id and d.generation = g.generation
                  )
                  and not exists (
                      select 1 from rentnerproxy.app_runtime_pending_secrets s
                      where s.installation_id = g.installation_id and s.generation = g.generation
                  )
                order by g.retired_at, g.installation_id, g.generation
                limit ${batchSize} for update skip locked
            ) returning 1
        )
        select
            (select count(*)::int from observed_operations) as "observedOperations",
            (select count(*)::int from removed_operations) as "removedOperations",
            (select count(*)::int from observed_generations) as "observedGenerations",
            (select count(*)::int from removed_generations) as "removedGenerations"
    `)
    if (!counts) throw new Error('App history retention did not report its batch')
    return counts
}

export function createAppRuntimeRetentionWorker() {
    const shutdown = new AbortController()
    let flight: Promise<void> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    function tick() {
        if (shutdown.signal.aborted) return
        let next = intervalMs
        flight = withBackgroundDatabaseContext(
            () =>
                getAuthDatabase().transaction((transaction) =>
                    collectAppRuntimeHistory(transaction, new Date()),
                ),
            shutdown.signal,
            'housekeeping',
        )
            .then((counts) => {
                if (Object.values(counts).some((count) => count === batchSize)) next = catchUpMs
            })
            .catch(() => {
                if (!shutdown.signal.aborted)
                    console.warn('[app-runtime] History retention temporarily unavailable')
            })
            .finally(() => {
                flight = undefined
                if (!shutdown.signal.aborted) {
                    timer = setTimeout(tick, next)
                    timer.unref?.()
                }
            })
    }

    return {
        start() {
            if (!flight && timer === undefined) tick()
        },
        async stop() {
            shutdown.abort()
            if (timer !== undefined) clearTimeout(timer)
            await flight
        },
    }
}
