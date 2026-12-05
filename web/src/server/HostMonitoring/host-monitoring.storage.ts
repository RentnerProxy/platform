// oxlint-disable-next-line import/no-unassigned-import -- Keeps the legacy archive lock server-only.
import '@tanstack/react-start/server-only'

import { sql } from 'drizzle-orm'
import { HOST_MONITORING_LIMITS } from '@/config/host-monitoring.config.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'

export async function lockMonitoring(transaction: AuthTransaction): Promise<void> {
    await transaction.execute(
        sql`select pg_advisory_xact_lock(${HOST_MONITORING_LIMITS.advisoryLockId})`,
    )
}
