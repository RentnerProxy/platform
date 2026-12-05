import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import type { HostMonitoringAppState } from '@/lib/HostMonitoring/Types/host-monitoring-app.types.ts'

export interface ProxyHostAppMonitoringRow {
    readonly state: HostMonitoringAppState | 'unavailable' | 'noData'
    readonly latency: string | null
    readonly observedAt: string | null
    /** observedAt in the UI language. */
    readonly observedAtLabel: string | null
}

export interface HostMonitoringAppRows {
    readonly rows: ReadonlyMap<string, ProxyHostAppMonitoringRow>
    /** The app that owns monitoring, once it answered; the cell links to its host tab. */
    readonly installationId: string | null
}

export interface ProxyHostAppMonitoringCellProps {
    readonly host: ProxyHostSummary
    readonly onOpenApp?: ((host: ProxyHostSummary, installationId: string) => void) | undefined
}

export interface HostAvailabilityBadgeProps {
    readonly availability: HostMonitoringAppState
}
