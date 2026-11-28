import { z } from 'zod'
import {
    LEGACY_HANDOFF_ABORT_REASONS,
    LEGACY_HANDOFF_LIMITS,
} from '@/config/legacy-handoff.config.ts'
import { appProviderProfileSchema, appRecordId } from '@/lib/AppUi/identifiers.ts'

export {
    appIdSchema,
    appProviderProfiles,
    appProviderProfileSchema,
    appProviderProfilesSchema,
    appRecordId,
} from '@/lib/AppUi/identifiers.ts'

// Platform's request schemas follow the Marketplace App API v1 contract.
export const appRpcLimits = {
    jsonBytes: 1_048_576,
    jsonDepth: 64,
    requestMs: 10_000,
} as const

export const appGenerationSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
export const appUidSchema = z.number().int().min(20_000).max(59_999)
export const appCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u)
export const appDelegationSchema = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/u)

export const appCapabilitySchema = z.discriminatedUnion('id', [
    z.strictObject({ id: z.literal('proxy.hosts.read.v1'), scope: z.literal('proxyHosts') }),
    z.strictObject({
        id: z.literal('proxy.hosts.manage-owned.v1'),
        scope: z.literal('ownedProxyHosts'),
    }),
    z.strictObject({
        id: z.literal('diagnostics.upstream.probe.v1'),
        scope: z.literal('proxyHosts'),
    }),
    z.strictObject({
        id: z.literal('diagnostics.upstream.probe.v2'),
        scope: z.literal('proxyHosts'),
    }),
    z.strictObject({ id: z.literal('notifications.publish.v1'), scope: z.literal('installation') }),
    z.strictObject({
        id: z.literal('notifications.incidents.manage.v1'),
        scope: z.literal('installation'),
    }),
    z.strictObject({
        id: z.literal('docker.inventory.observe.v1'),
        scope: z.literal('dockerConnections'),
    }),
    z.strictObject({ id: z.literal('dns.challenge.manage.v1'), scope: z.literal('dnsZones') }),
    z.strictObject({
        id: z.literal('engine.contributions.submit.v1'),
        scope: z.literal('ownedEngineResources'),
    }),
    z.strictObject({
        id: z.literal('identity.provider.register.v1'),
        scope: z.literal('identityProviders'),
    }),
    z.strictObject({ id: z.literal('access.logs.read.v1'), scope: z.literal('proxyHosts') }),
    z.strictObject({
        id: z.literal('security.enforcement.contribute.v1'),
        scope: z.literal('ownedEngineResources'),
    }),
])

/** The resource of a grant for all proxy hosts. */
export const ALL_PROXY_HOSTS_RESOURCE = 'all'

/**
 * A capability as a grant names it: the scope the manifest requests, or all proxy hosts, which the
 * Owner may approve instead of selected hosts for reading and probing. It includes hosts created
 * later; managing hosts stays limited to owned hosts.
 */
export const appGrantCapabilitySchema = z.union([
    appCapabilitySchema,
    z.strictObject({
        id: z.enum([
            'proxy.hosts.read.v1',
            'diagnostics.upstream.probe.v1',
            'diagnostics.upstream.probe.v2',
        ]),
        scope: z.literal('allProxyHosts'),
    }),
])

export const appProviderRegistrationSchema = z.strictObject({
    id: appRecordId,
    profile: appProviderProfileSchema,
    version: z.literal('1.0.0'),
})
export const appProviderRegistrationsSchema = z
    .array(appProviderRegistrationSchema)
    .min(1)
    .max(32)
    .refine((providers) => new Set(providers.map(({ id }) => id)).size === providers.length)

const hostname = z
    .string()
    .max(253)
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)

export const appAuthorizationRequest = z.strictObject({
    capability: appCapabilitySchema,
    resourceId: appRecordId,
})
export const appProxyHostQuery = z.strictObject({
    limit: z.number().int().min(1).max(100),
    cursor: appCursorSchema.optional(),
})
export const appProxyHostChange = z.discriminatedUnion('action', [
    z.strictObject({
        action: z.literal('upsert'),
        hostId: appRecordId,
        expectedRevision: appRecordId.nullable(),
        hostname,
        upstream: z.strictObject({
            scheme: z.enum(['http', 'https']),
            address: z.union([z.ipv4(), z.ipv6(), hostname]),
            port: z.number().int().min(1).max(65_535),
        }),
    }),
    z.strictObject({
        action: z.literal('remove'),
        hostId: appRecordId,
        expectedRevision: appRecordId,
    }),
])
export const appUpstreamProbe = z.strictObject({
    hostId: appRecordId,
    timeoutMs: z.number().int().min(1).max(10_000),
})
/** The most probes one monitoring-class batch may name. */
export const APP_UPSTREAM_PROBE_BATCH_LIMIT = 32
export const appUpstreamProbeBatch = z.strictObject({
    probes: z
        .array(
            z.strictObject({
                hostId: appRecordId,
                domain: hostname,
                // Leaves room for both host fences within the App API request deadline.
                timeoutMs: z.number().int().min(1_000).max(8_000),
            }),
        )
        .min(1)
        .max(APP_UPSTREAM_PROBE_BATCH_LIMIT)
        .refine((probes) => new Set(probes.map(({ hostId }) => hostId)).size === probes.length),
})
const appIncidentCategorySchema = z.strictObject({
    id: appRecordId,
    name: z.string().regex(/^[^\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]{1,80}$/u),
    resource: z.enum(['proxyHost', 'none']),
})
export const appIncidentCategoriesSchema = z
    .array(appIncidentCategorySchema)
    .max(16)
    .refine((categories) => new Set(categories.map(({ id }) => id)).size === categories.length)
export const appNotification = z.strictObject({
    category: appRecordId,
    severity: z.enum(['info', 'warning', 'error']),
    title: z.string().regex(/^[^\p{Cc}\p{Cs}]{1,80}$/u),
    message: z.string().regex(/^[^\p{Cc}\p{Cs}]{1,400}$/u),
})
/**
 * App text renders as plain text on one line: no control, surrogate, format, line or paragraph
 * separator characters, and no links. Like both contract SDKs, only ASCII letters fold case.
 */
const linkLike = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)/u
const isPlainText = (value: string) =>
    !linkLike.test(value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase()))
const incidentTitle = z
    .string()
    .regex(/^[^\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]{1,80}$/u)
    .refine(isPlainText)
const incidentMessage = z
    .string()
    .regex(/^[^\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]{1,400}$/u)
    .refine(isPlainText)
export const appIncidentChange = z.discriminatedUnion('status', [
    z.strictObject({
        status: z.literal('open'),
        category: appRecordId,
        severity: z.enum(['warning', 'error', 'critical']),
        title: incidentTitle,
        message: incidentMessage,
        resourceId: appRecordId.optional(),
    }),
    z.strictObject({ status: z.literal('resolved') }),
])
const appLegacyHandoffDigest = z.string().regex(/^[a-f0-9]{64}$/u)
export const appLegacyHandoffPartRequest = z.strictObject({
    digest: appLegacyHandoffDigest,
    sequence: z
        .number()
        .int()
        .min(0)
        .max(LEGACY_HANDOFF_LIMITS.maximumParts - 1),
})
export const appLegacyHandoffCommit = z.strictObject({ digest: appLegacyHandoffDigest })
// A protocol version number as the manifest contract writes it.
const appProtocolVersion = z
    .string()
    .regex(/^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/u)
/** The versions an installation negotiated, which the core derives from the manifest ranges. */
export const appNegotiatedVersions = z.strictObject({
    appProtocol: appProtocolVersion,
    platformApi: appProtocolVersion,
    uiBridge: appProtocolVersion.optional(),
})
export const appLegacyHandoffAbort = z.strictObject({
    digest: appLegacyHandoffDigest,
    reason: z.enum(LEGACY_HANDOFF_ABORT_REASONS),
    detail: z
        .string()
        .regex(/^[^\p{Cc}\p{Cs}]{1,500}$/u)
        .optional(),
})
export const appAuditEvent = z.strictObject({
    action: appRecordId,
    outcome: z.enum(['succeeded', 'rejected', 'failed']),
    resourceId: appRecordId.optional(),
})

export type AppNotificationInput = z.infer<typeof appNotification>
export type AppIncidentChangeInput = z.infer<typeof appIncidentChange>
export type AppAuditEventInput = z.infer<typeof appAuditEvent>

/** Bound decoded JSON before validating the v1 shapes or using any member. */
export function isAppWireJson(value: unknown, depth = 0): boolean {
    if (value === null || typeof value === 'boolean') return true
    if (typeof value === 'number') return Math.abs(value) <= Number.MAX_SAFE_INTEGER
    if (typeof value === 'string') return !/\p{Cs}/u.test(value)
    if (typeof value !== 'object' || depth >= appRpcLimits.jsonDepth) return false
    if (Array.isArray(value)) {
        return value.every((item: unknown) => isAppWireJson(item, depth + 1))
    }
    return Object.entries(value).every(
        ([key, member]) => !/\p{Cs}/u.test(key) && isAppWireJson(member, depth + 1),
    )
}
