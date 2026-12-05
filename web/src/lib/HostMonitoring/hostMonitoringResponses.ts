import { z } from 'zod'
import { HOST_MONITORING_UI } from '@/config/host-monitoring-ui.config.ts'

const uuid = z.uuid().refine((value) => value === value.toLowerCase())

const appHost = z.strictObject({
    proxyHostId: uuid,
    state: z.enum(['healthy', 'unhealthy', 'unknown', 'stale']),
    latencyMs: z.number().int().min(0).max(600_000).nullable(),
    observedAt: z.iso.datetime().nullable(),
})

export const hostMonitoringAppSummaryResponseSchema = z.discriminatedUnion('status', [
    z.strictObject({
        status: z.literal('available'),
        installationId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
        hosts: z.array(appHost).max(HOST_MONITORING_UI.summaryBatchLimit),
    }),
    z.strictObject({ status: z.literal('unavailable') }),
])
