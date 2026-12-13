import type { AuditEventInput } from '@/lib/Admin/AuditLogs/Types/audit-events.types.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'
import { publishApplicationChange } from './applicationChanges.ts'
import { topicsForAuditedMutation } from './audited-live-topics.ts'

const changedTransactions = new WeakMap<object, Set<LiveTopic>>()
function addChangedTopics(transaction: object, topics: Iterable<LiveTopic>): void {
    const changed = changedTransactions.get(transaction) ?? new Set<LiveTopic>(['audit-logs'])
    for (const topic of topics) changed.add(topic)
    changedTransactions.set(transaction, changed)
}

export function markAuditedApplicationMutation(transaction: object, event: AuditEventInput): void {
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
        return result
    } finally {
        if (current) changedTransactions.delete(current)
    }
}
