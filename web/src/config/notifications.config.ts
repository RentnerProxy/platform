export const NOTIFICATION_CATEGORIES = [
    'certificate_renewal',
    'ddns',
    'backup',
    'proxy_configuration',
    'host_availability',
    'app_incident',
] as const
/** The grant that lets an installed app raise incidents. */
export const APP_INCIDENT_CAPABILITY = 'notifications.incidents.manage.v1'
/** Bounds of the incidents an app raises; the app contract fixes the text limits. */
export const APP_INCIDENT_LIMITS = {
    transitionWindowMs: 30_000,
    title: 80,
    message: 400,
    openPerInstallation: 32,
    // Continuations of exported built-in outages count apart; there is at most one per policy.
    openContinuationsPerInstallation: 1_000,
    channelCategories: 64,
} as const
export const NOTIFICATION_SEVERITIES = ['warning', 'error', 'critical'] as const
/**
 * How long built-in host outages stay open for the monitoring app after it committed the handoff.
 * The app continues each one by its incident ID right after commit; one it never continues is
 * dropped silently afterwards instead of holding an incident slot.
 */
export const HOST_AVAILABILITY_HANDOVER_MS = 24 * 60 * 60 * 1_000
export const NOTIFICATION_SETTINGS_KEY = 'notification_configuration_v1'
export const NOTIFICATION_STATE_KEY = 'notification_delivery_state_v1'
export const NOTIFICATION_STATE_METADATA_KEY = 'notification_delivery_metadata_v1'
export const NOTIFICATION_SECRET_CONTEXT = 'rentnerproxy:notifications:v1:'
export const NOTIFICATION_LIMITS = {
    channels: 16,
    totalChannels: 256,
    incidents: 1_024,
    // Frozen built-in host outages and the app incidents continuing them, at most one of each per
    // monitoring policy. They stay apart from the shared limit the other categories use.
    handoverIncidents: 2_000,
    deliveries: 256,
    platformDeliveryReserve: 16,
    // Let several 15-second backup audit passes renew the reservation while the queue drains.
    backupDeliveryReservationMs: 60_000,
    platformIncidentReserve: 16,
    payloadBytes: 16_384,
    stateBytes: 4 * 1_024 * 1_024,
    attempts: 8,
    retentionMs: 7 * 24 * 60 * 60 * 1_000,
    deliveryLifetimeMs: 24 * 60 * 60 * 1_000,
    leaseMs: 90_000,
    retryInitialMs: 30_000,
    retryMaximumMs: 60 * 60 * 1_000,
    transportTimeoutMs: 15_000,
    dnsTimeoutMs: 5_000,
    pollIntervalMs: 15_000,
    proxyApplyGraceMs: 30_000,
    deliveriesPerTick: 8,
    concurrency: 8,
    channelConcurrency: 1,
    ownerConcurrency: 2,
    transportConcurrency: 4,
    categoryConcurrency: 4,
    rateWindowMs: 1_000,
    globalRate: 16,
    channelRate: 4,
    ownerRate: 8,
    transportRate: 8,
    categoryRate: 8,
    wakeCoalesceMs: 50,
    retryJitterRatio: 0.2,
    collectionTimeoutMs: 35_000,
} as const
