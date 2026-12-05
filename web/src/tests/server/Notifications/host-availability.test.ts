import { randomUUID } from 'node:crypto'
import { expect, test } from 'bun:test'
import { cancelHostAvailabilityIncidents } from '@/server/Notifications/host-availability.ts'
import {
    claimNotificationDelivery,
    createNotificationState,
    finishNotificationDelivery,
    observeNotificationSignals,
} from '@/server/Notifications/incident-engine.ts'
import { notificationStateSchema } from '@/server/Notifications/notification-state.validation.ts'
import type {
    NotificationEngineConfiguration,
    NotificationState,
} from '@/server/Notifications/Types/notification-state.types.ts'
import { seedHistoricalHostOutage } from '@/tests/Helpers/historicalHostOutage.ts'

const incidentId = '00000000-0000-4000-8000-000000000289'
const configuration: NotificationEngineConfiguration = {
    enabled: true,
    pausedAfterRestore: false,
    channels: [
        {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'Host incidents',
            kind: 'webhook',
            revision: 1,
            enabled: true,
            events: ['host_availability'],
            minimumSeverity: 'error',
            thresholdSeconds: 0,
            recovery: true,
        },
    ],
}

function restart(state: NotificationState): NotificationState {
    return notificationStateSchema.parse(JSON.parse(JSON.stringify(state)))
}

function archivedOutage(): NotificationState {
    return seedHistoricalHostOutage(
        createNotificationState(),
        configuration,
        {
            incidentId,
            proxyHostId: '00000000-0000-4000-8000-000000000002',
            startedAt: 1_000,
            occurredAt: 3_000,
            failures: 3,
            host: {
                policyId: '00000000-0000-4000-8000-000000000003',
                policyVersion: '00000000-0000-4000-8000-000000000004',
                contextProof: 'sha256:' + 'a'.repeat(64),
                contextRevision: 'sha256:' + 'b'.repeat(64),
                domain: 'service.example.test',
                failureCode: 'upstream_timeout',
                detectedAt: new Date(3_000).toISOString(),
                recoveryStartedAt: null,
                managementPath: '/proxy-hosts',
            },
        },
        3_000,
        randomUUID,
    )
}

test('legacy incident and its queued delivery retain their identity across worker polls and restarts', () => {
    let state = archivedOutage()
    const original = state.deliveries[0]!
    for (let poll = 0; poll < 20; poll++) {
        state = observeNotificationSignals(
            restart(state),
            configuration,
            [],
            4_000 + poll,
            randomUUID,
        )
    }
    expect(state.incidents.map(({ id, failures }) => ({ id, failures }))).toEqual([
        { id: incidentId, failures: 3 },
    ])
    expect(state.deliveries).toEqual([original])
})

test('cancelling an archived host outage ignores a late acknowledgement', () => {
    const claimed = claimNotificationDelivery(archivedOutage(), configuration, 4_000, randomUUID)
    expect(claimed.delivery).not.toBeNull()
    const cancelled = cancelHostAvailabilityIncidents(claimed.state, new Set([incidentId]), 5_000)
    expect(cancelled.incidents).toEqual([])
    expect(cancelled.deliveries[0]?.status).toBe('cancelled')
    const afterAcknowledgement = finishNotificationDelivery(
        cancelled,
        configuration,
        claimed.delivery!.leaseToken,
        { success: true },
        5_001,
    )
    expect(afterAcknowledgement.deliveries[0]?.status).toBe('cancelled')
    expect(
        claimNotificationDelivery(restart(afterAcknowledgement), configuration, 9_000, randomUUID)
            .delivery,
    ).toBeNull()
})
