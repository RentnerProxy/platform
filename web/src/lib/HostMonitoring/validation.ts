import { z } from 'zod'
import { HOST_MONITORING_UI } from '@/config/host-monitoring-ui.config.ts'

const uuid = z.uuid().refine((value) => value === value.toLowerCase())
export const hostMonitoringSummarySchema = z.strictObject({
    proxyHostIds: z
        .array(uuid)
        .min(1)
        .max(HOST_MONITORING_UI.summaryBatchLimit)
        .refine((ids) => new Set(ids).size === ids.length),
})
