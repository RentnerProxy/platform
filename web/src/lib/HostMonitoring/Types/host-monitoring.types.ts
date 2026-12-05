import type { HOST_MONITORING_OUTCOME_CODES } from '@/config/host-monitoring.config.ts'

export type HostMonitoringState = 'unknown' | 'healthy' | 'unhealthy'
export type HostMonitoringOutcomeCode = (typeof HOST_MONITORING_OUTCOME_CODES)[number]

export interface HostMonitoringContext {
    readonly proof: string
    readonly revision: string
}
