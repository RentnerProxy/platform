import type { MANAGED_BACKUP_SMOKE_STAGES } from '../managed-backup-diagnostics.ts'

export type ManagedBackupSmokeStage = (typeof MANAGED_BACKUP_SMOKE_STAGES)[number]

/** Unvalidated job fields; diagnostics accept only the job schema's closed enums. */
export interface ManagedBackupJobOutcome {
    state: unknown
    error: unknown
}
