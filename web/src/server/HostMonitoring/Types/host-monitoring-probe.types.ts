import type { DomainDiagnosticsContext } from '@/server/RuntimeDiagnostics/Types/domain-diagnostics.types.ts'
import type { HostMonitoringContext } from '@/lib/HostMonitoring/Types/host-monitoring.types.ts'

export interface HostMonitoringProbeContext extends DomainDiagnosticsContext {
    readonly availability: HostMonitoringContext
}
