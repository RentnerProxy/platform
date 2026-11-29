import type { RestoreCheckpoint } from './fixtures/Types/managed-restore-probe.types.ts'
import type { ManagedBackupJobOutcome } from './Types/managed-backup-diagnostics.types.ts'
import { isManagedBackupJobOutcome, managedBackupJobOutcome } from './managed-backup-diagnostics.ts'

export const RESTORE_CHECKPOINTS = [
    'fixture',
    'management-proxy',
    'seed',
    'backup-connect',
    'backup-start',
    'backup-complete',
    'session-update',
    'restore-connect',
    'restore-start',
    'restore-complete',
    'progress',
    'completion-stream',
    'completion-api',
    'completion-files',
    'interrupted-checkpoint',
    'recovery-fixture',
] as const

const checkpoints: ReadonlySet<string> = new Set(RESTORE_CHECKPOINTS)

/** Accept a fixed checkpoint and category, optionally followed by one validated job outcome. */
export function isOnlineRestoreDiagnostic(line: string): boolean {
    if (line.includes('\n') || line.includes('\r')) return false
    const match =
        /^Managed online restore checkpoint: ([a-z-]+) category=(?:assertion|timeout|other)(?: (state=\S+ error=\S+))?$/u.exec(
            line,
        )
    return (
        match !== null &&
        checkpoints.has(match[1]!) &&
        (match[2] === undefined || isManagedBackupJobOutcome(match[2]))
    )
}

/** Classify a checkpoint failure; a failed or interrupted waited-for job adds only its schema enums. */
export function onlineRestoreFailureDiagnostic(
    phase: RestoreCheckpoint,
    error: unknown,
    job?: ManagedBackupJobOutcome,
): string {
    const category =
        error instanceof Error
            ? error.name === 'AssertionError'
                ? 'assertion'
                : error.name === 'TimeoutError' || error.name === 'AbortError'
                  ? 'timeout'
                  : 'other'
            : 'other'
    const line = `Managed online restore checkpoint: ${phase} category=${category}`
    const outcome = managedBackupJobOutcome(job)
    if (outcome && isOnlineRestoreDiagnostic(line + ' ' + outcome)) return line + ' ' + outcome
    return isOnlineRestoreDiagnostic(line)
        ? line
        : 'Managed online restore checkpoint: fixture category=other'
}
