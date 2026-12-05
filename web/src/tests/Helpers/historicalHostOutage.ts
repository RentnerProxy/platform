import { admitNotificationIncidents } from '@/server/Notifications/incident-engine.ts'
import type {
    NotificationEngineConfiguration,
    NotificationIncident,
    NotificationState,
} from '@/server/Notifications/Types/notification-state.types.ts'

/** Seed an open host incident and the notices already queued on an older platform. */
export function seedHistoricalHostOutage(
    state: NotificationState,
    configuration: NotificationEngineConfiguration,
    outage: {
        readonly incidentId: string
        readonly proxyHostId: string
        readonly startedAt: number
        readonly occurredAt: number
        readonly failures: number
        readonly host: NonNullable<NotificationIncident['host']>
    },
    now: number,
    makeId: () => string,
): NotificationState {
    const next = structuredClone(state)
    next.incidents.push({
        id: outage.incidentId,
        category: 'host_availability',
        resourceId: outage.proxyHostId,
        severity: 'error',
        startedAt: outage.startedAt,
        observedAt: outage.occurredAt,
        evidence: outage.incidentId,
        failures: outage.failures,
        recoveredAt: null,
        recoveryEvidence: null,
        channels: [],
        host: {
            ...outage.host,
            subscriptions: configuration.channels
                .filter(
                    (channel) => channel.enabled && channel.events.includes('host_availability'),
                )
                .map((channel) => ({ channelId: channel.id, channelRevision: channel.revision })),
        },
    })
    admitNotificationIncidents(next, configuration, now, makeId, outage.incidentId)
    return next
}
