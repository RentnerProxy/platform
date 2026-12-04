import type { AuditEventInput } from '@/lib/Admin/AuditLogs/Types/audit-events.types.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'
import { publishApplicationChange } from './applicationChanges.ts'
import { topicsForAuditedMutation } from './audited-live-topics.ts'
import { affectsDockerDiscovery, publishDiscoveryChange } from './discoveryChanges.ts'

const changedTransactions = new WeakMap<object, Set<LiveTopic>>()
const discoveryTransactions = new WeakSet<object>()
const discoveryReconciliations = new WeakSet<object>()

/** Discovery already schedules its bounded continuation; its own writes must not re-invalidate itself. */
export function markDiscoveryReconciliation(transaction: object): void {
    discoveryReconciliations.add(transaction)
}

function addChangedTopics(transaction: object, topics: Iterable<LiveTopic>): void {
    const changed = changedTransactions.get(transaction) ?? new Set<LiveTopic>(['audit-logs'])
    for (const topic of topics) changed.add(topic)
    changedTransactions.set(transaction, changed)
}

export function markAuditedApplicationMutation(transaction: object, event: AuditEventInput): void {
    if (affectsDockerDiscovery(event)) discoveryTransactions.add(transaction)
    if (
        (event.actorKind !== 'system' && (event.actorKind !== 'user' || !event.actorUserId)) ||
        event.result !== 'success' ||
        event.resource === 'config-export' ||
        event.action === 'login' ||
        event.metadata?.changedFields?.length === 0
    )
        return
    addChangedTopics(transaction, topicsForAuditedMutation(event))
}

export async function withCommittedApplicationChanges<TTransaction extends object, TResult>(
    commit: (operation: (transaction: TTransaction) => Promise<TResult>) => Promise<TResult>,
    operation: (transaction: TTransaction) => Promise<TResult>,
    parent?: object,
): Promise<TResult> {
    let current: TTransaction | undefined
    try {
        const result = await commit(async (transaction) => {
            current = transaction
            return operation(transaction)
        })
        const topics = current && changedTransactions.get(current)
        if (topics) {
            if (parent) addChangedTopics(parent, topics)
            else publishApplicationChange([...topics])
        }
        if (
            current &&
            discoveryTransactions.has(current) &&
            !discoveryReconciliations.has(current)
        ) {
            if (parent) discoveryTransactions.add(parent)
            else publishDiscoveryChange()
        }
        return result
    } finally {
        if (current) changedTransactions.delete(current)
        if (current) discoveryTransactions.delete(current)
        if (current) discoveryReconciliations.delete(current)
    }
}
