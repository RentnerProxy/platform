export const HOST_MONITORING_LIMITS = {
    maxPolicies: 1_000,
    transactionTimeoutMs: 2_000,
    advisoryLockId: 7_421_916,
} as const

/**
 * The monitoring legacy handoff export. `Types/host-monitoring-handoff.types.ts` documents the
 * format; a new column or kind needs a new version.
 */
export const HOST_MONITORING_HANDOFF = {
    format: 'rentnerproxy.monitoring',
    version: 1,
    // Rows fetched per cursor read. Parts are cut by bytes, so this bounds memory, not the format.
    fetchRows: 8_192,
    columns: {
        policies: [
            'id',
            'proxyHostId',
            'domain',
            'enabled',
            'intervalSeconds',
            'timeoutMs',
            'expectedStatus',
            'failureThreshold',
            'recoveryThreshold',
            'retentionDays',
            'sampleLimit',
            'incidentLimit',
            'version',
            'state',
            'failureCount',
            'recoveryCount',
            'failureStartedAt',
            'recoveryStartedAt',
            'lastCheckedAt',
            'lastOutcome',
            'lastCode',
            'lastDurationMs',
            'lastHttpStatus',
            'nextCheckAt',
            'createdAt',
            'updatedAt',
        ],
        observations: [
            'id',
            'policyId',
            'policyVersion',
            'checkedAt',
            'status',
            'code',
            'durationMs',
            'httpStatus',
        ],
        incidents: [
            'id',
            'policyId',
            'startedAt',
            'detectedAt',
            'recoveryStartedAt',
            'recoveredAt',
            'failureCode',
            'recoveryCode',
            'closedReason',
            'closedAt',
        ],
    },
} as const

/**
 * How the proxy host table reads host availability from the monitoring app once the app owns the
 * monitoring domain. Every call is bounded in count, size and time, and shared and cached briefly.
 */
export const HOST_MONITORING_APP = {
    // The contract's largest `limit`: one sample per proxy host of an installation sized for 1,000 hosts.
    providerLimit: 1_000,
    // One provider call may take this long; a slower app counts as unavailable.
    timeoutMs: 5_000,
    // A successful answer is reused this long, so the table's polling costs the app one call per window.
    cacheTtlMs: 20_000,
    // A failed call is remembered shorter, but still bounds the calls to a failing app.
    failureTtlMs: 5_000,
    maxCachedInstallations: 8,
    resultLimitBytes: 1_048_576,
    // Two default probe intervals, one timeout and a 15-second allowance.
    staleAfterMs: 2 * 60_000 + 3_000 + 15_000,
    // Clock differences between the app and the platform below this are not "in the future".
    futureSkewMs: 5_000,
    pollIntervalMs: 20_000,
} as const

export const HOST_MONITORING_OUTCOME_CODES = [
    'expected_status',
    'unexpected_status',
    'upstream_unreachable',
    'upstream_timeout',
    'upstream_dns_failed',
    'tls_failed',
    'configuration_stale',
    'configuration_changed',
    'host_not_active',
    'runtime_unavailable',
    'busy',
    'invalid_response',
] as const
