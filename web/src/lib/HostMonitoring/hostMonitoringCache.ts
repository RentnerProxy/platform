export const hostMonitoringQueryKeys = {
    all: ['host-monitoring'] as const,
    appSummary: (proxyHostIds: readonly string[]) =>
        ['host-monitoring', 'app-summary', proxyHostIds.toSorted()] as const,
}
