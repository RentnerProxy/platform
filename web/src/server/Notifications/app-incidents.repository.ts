// oxlint-disable-next-line import/no-unassigned-import -- App incident authority is a privileged transaction boundary.
import '@tanstack/react-start/server-only'

import { randomUUID } from 'node:crypto'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { APP_INCIDENT_CAPABILITY, NOTIFICATION_LIMITS } from '@/config/notifications.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { PermissionKey } from '@/config/Types/permissions-config.types.ts'
import {
    appRuntimeGenerations,
    appRuntimeGrants,
    appRuntimeOwnedProxyHosts,
    hostDomains,
    legacyFeatureHandoffs,
    proxyHosts,
    type AppRuntimeStoredIncidentCategory,
} from '@/db/schema.ts'
import type { AppIncidentResolution } from '@/lib/Notifications/Types/notifications.types.ts'
import { ALL_PROXY_HOSTS_RESOURCE } from '@/server/AppRuntime/contract.ts'
import { HOST_EVENT_CAPABILITIES } from '@/server/AppRuntime/host-events.server.ts'
import type { AuthTransaction } from '@/server/Auth/Core/Types/database.types.ts'
import { resolveAppIncidents } from './app-incidents.ts'
import { observeNotificationSignals } from './incident-engine.ts'
import { resolveEffectiveNotificationConfigurationInTransaction } from './notification-access.ts'
import {
    lockNotificationConfiguration,
    lockNotificationRuntime,
    readNotificationRuntime,
    writeNotificationRuntime,
} from './notification-storage.ts'
import type { NotificationDeliveryClaim } from './Types/notification-internal.types.ts'
import type { AppIncidentFacts } from './Types/app-incidents.types.ts'
import type { NotificationIncident, NotificationState } from './Types/notification-state.types.ts'

type OpenAppIncident = NotificationIncident & {
    app: NonNullable<NotificationIncident['app']>
}

type AppIncidentSnapshot = AppIncidentFacts & {
    readonly categories: ReadonlyMap<string, readonly AppRuntimeStoredIncidentCategory[]>
    readonly monitoringOwner: string | null
}

type AppIncidentSnapshotRow = {
    active: string[]
    categories: Record<string, readonly AppRuntimeStoredIncidentCategory[]>
    grants: AppIncidentFacts['grants']
    owned: { installationId: string; proxyHostId: string; hostId: string }[]
    hostnames: Record<string, string | null>
    monitoring_owner: string | null
}

function isOpenAppIncident(incident: NotificationIncident): incident is OpenAppIncident {
    return incident.app !== undefined && incident.recoveredAt === null
}

/**
 * Read what decides whether the apps may still assert their incidents. The app tables are read
 * without locks: a change that commits after this read is seen by the next reconcile.
 */
async function readAppIncidentFacts(
    transaction: AuthTransaction,
    incidents: readonly NotificationIncident[],
    includePending = false,
): Promise<AppIncidentSnapshot> {
    const pending = incidents.flatMap(({ pendingAppChange }) =>
        includePending && pendingAppChange?.kind === 'open' ? [pendingAppChange] : [],
    )
    const installationIds = [
        ...new Set(
            incidents.flatMap((incident) => (incident.app ? [incident.app.installationId] : [])),
        ),
    ]
    const hostIds = [
        ...new Set(
            incidents.flatMap((incident) => [
                ...(incident.app?.resource ? [incident.app.resource.proxyHostId] : []),
                ...(incident.pendingAppChange?.kind === 'open' &&
                incident.pendingAppChange.app.resource
                    ? [incident.pendingAppChange.app.resource.proxyHostId]
                    : []),
            ]),
        ),
    ]
    const generations = appRuntimeGenerations
    const grants = appRuntimeGrants
    const owned = appRuntimeOwnedProxyHosts
    const handoffs = legacyFeatureHandoffs
    const liveLease = gt(generations.leaseExpiresAt, new Date())
    // Liveness follows the lease alone, as the platform authority does. A start or update retires
    // the running generation before it registers the next one within that lease, and a crashed
    // app that renews nothing stops counting once its lease ends, whatever state its row keeps.
    const active = sql`select distinct ${generations.installationId} from ${generations}
        where ${and(inArray(generations.installationId, installationIds), liveLease)}`
    const categories =
        pending.length === 0
            ? sql`'{}'::jsonb`
            : sql`(select coalesce(jsonb_object_agg(${generations.installationId}, ${generations.incidentCategories}), '{}'::jsonb)
                from ${generations}
                where ${and(
                    inArray(generations.installationId, [
                        ...new Set(pending.map(({ app }) => app.installationId)),
                    ]),
                    eq(generations.state, 'active'),
                    liveLease,
                )})`
    const monitoringOwner = pending.some(({ continues }) => continues !== undefined)
        ? sql`(select ${handoffs.installationId} from ${handoffs}
             where ${and(eq(handoffs.domain, 'monitoring'), eq(handoffs.state, 'committed'))})`
        : sql`null`
    // At READ COMMITTED, a successor's categories and replacement grants must be read in one
    // statement. That gives every subquery the same snapshot without locking the app tables.
    const [row] = (await transaction.execute(sql`select
        (select coalesce(jsonb_agg(installation_id), '[]'::jsonb) from (${active}) live) as active,
        ${categories} as categories,
        (select coalesce(jsonb_agg(jsonb_build_object(
            'installationId', ${grants.installationId}, 'capabilityId', ${grants.capabilityId},
            'scope', ${grants.scope}, 'resourceId', ${grants.resourceId}
        )), '[]'::jsonb) from ${grants} where ${and(
            inArray(grants.installationId, installationIds),
            inArray(grants.capabilityId, [APP_INCIDENT_CAPABILITY, ...HOST_EVENT_CAPABILITIES]),
        )}) as grants,
        (select coalesce(jsonb_agg(jsonb_build_object(
            'installationId', ${owned.installationId}, 'proxyHostId', ${owned.proxyHostId}, 'hostId', ${owned.hostId}
        )), '[]'::jsonb) from ${owned} where ${and(
            inArray(owned.installationId, installationIds),
            inArray(owned.proxyHostId, hostIds),
        )}) as owned,
        (select coalesce(jsonb_object_agg(${proxyHosts.id}, (
            select ${hostDomains.domain} from ${hostDomains}
            where ${hostDomains.proxyHostId} = ${proxyHosts.id} order by ${hostDomains.domain} limit 1
        )), '{}'::jsonb) from ${proxyHosts} where ${inArray(proxyHosts.id, hostIds)}) as hostnames,
        ${monitoringOwner} as monitoring_owner`)) as AppIncidentSnapshotRow[]
    if (!row) throw new Error('Missing app incident authority snapshot')
    return {
        active: new Set(row.active),
        categories: new Map(Object.entries(row.categories)),
        grants: row.grants,
        owned: new Map(
            row.owned.map(({ installationId, proxyHostId, hostId }) => [
                `${installationId}:${proxyHostId}`,
                hostId,
            ]),
        ),
        hostnames: new Map(Object.entries(row.hostnames)),
        monitoringOwner: row.monitoring_owner,
    }
}

function holdsIncidentGrant(facts: AppIncidentFacts, installationId: string) {
    return facts.grants.some(
        (grant) =>
            grant.installationId === installationId &&
            grant.capabilityId === APP_INCIDENT_CAPABILITY &&
            grant.scope === 'installation' &&
            grant.resourceId === installationId,
    )
}

/** A grant to read or probe the host covers it, whether it names the platform or the app's ID. */
function coversHost(facts: AppIncidentFacts, installationId: string, proxyHostId: string) {
    const ownedHostId = facts.owned.get(`${installationId}:${proxyHostId}`)
    return facts.grants.some(
        (grant) =>
            grant.installationId === installationId &&
            HOST_EVENT_CAPABILITIES.some((capability) => capability === grant.capabilityId) &&
            ((grant.scope === 'allProxyHosts' && grant.resourceId === ALL_PROXY_HOSTS_RESOURCE) ||
                (grant.scope === 'proxyHosts' &&
                    (grant.resourceId === proxyHostId || grant.resourceId === ownedHostId))),
    )
}

/** Why the platform can no longer keep an open incident, or undefined while the app may. */
function unkeepableReason(
    { installationId, resource }: OpenAppIncident['app'],
    facts: AppIncidentFacts,
): AppIncidentResolution | undefined {
    if (!facts.active.has(installationId)) return 'appStopped'
    if (!holdsIncidentGrant(facts, installationId)) return 'grantRevoked'
    if (
        resource &&
        (!facts.hostnames.has(resource.proxyHostId) ||
            !coversHost(facts, installationId, resource.proxyHostId))
    )
        return 'resourceUnavailable'
    return undefined
}

/**
 * Close the open app incidents whose installation stopped or lost the incident grant, and those
 * whose host is gone or no longer covered, each with its reason. It reads app tables without
 * locking them, like the host availability reconcile.
 */
export async function reconcileAppIncidentsInTransaction(
    transaction: AuthTransaction,
    state: NotificationState,
    now: number,
    removedInstallationId?: string,
): Promise<NotificationState> {
    const open = state.incidents.filter(isOpenAppIncident)
    if (open.length === 0) return state
    const read = await readAppIncidentFacts(transaction, open, true)
    // A removed installation is stopped, whatever lease its last generation still holds.
    const facts =
        removedInstallationId === undefined
            ? read
            : {
                  ...read,
                  active: new Set([...read.active].filter((id) => id !== removedInstallationId)),
              }
    const resolutions = new Map<string, AppIncidentResolution>()
    for (const incident of open) {
        const reason = unkeepableReason(incident.app, facts)
        if (reason !== undefined) resolutions.set(incident.id, reason)
    }
    const resolved = resolveAppIncidents(state, resolutions, now)
    if (!resolved.incidents.some(({ pendingAppChange }) => pendingAppChange?.kind === 'open'))
        return resolved
    // A replacement may name a different category or host. Its original assertion passed
    // admission, but that target may have disappeared while the current episode remained valid.
    let updated = false
    const incidents = resolved.incidents.map((incident) => {
        const change = incident.pendingAppChange
        if (change?.kind !== 'open') return incident
        const { app, continues } = change
        const declared = facts.categories.get(app.installationId)
        if (
            unkeepableReason(app, facts) !== undefined ||
            (declared !== undefined &&
                !declared.some(
                    (category) =>
                        category.id === app.categoryId &&
                        category.resource === (app.resource ? 'proxyHost' : 'none'),
                )) ||
            (continues !== undefined && facts.monitoringOwner !== app.installationId)
        ) {
            updated = true
            const { pendingAppChange: _removed, ...kept } = incident
            return kept
        }
        // A restart can leave the installation leased without an active generation.
        // Keep its accepted assertion and recheck when a generation can confirm the category.
        if (declared === undefined && change.dueAt <= now) {
            updated = true
            return {
                ...incident,
                pendingAppChange: { ...change, dueAt: now + NOTIFICATION_LIMITS.pollIntervalMs },
            }
        }
        return incident
    })
    return updated ? { ...resolved, incidents } : resolved
}

/**
 * Resolve a removed installation's open incidents at once. A stop needs no call: the reconcile
 * resolves its incidents once the last generation's lease ends, while a start or an update
 * registers its next generation within that lease. The caller holds the installation lock;
 * configuration and runtime follow in the usual order.
 */
export async function resolveRemovedAppIncidentsInTransaction(
    transaction: AuthTransaction,
    installationId: string,
): Promise<void> {
    const snapshot = await readNotificationRuntime(transaction)
    if (
        !snapshot.engine.incidents.some(
            (incident) =>
                isOpenAppIncident(incident) && incident.app.installationId === installationId,
        )
    )
        return
    const configuration = await resolveEffectiveNotificationConfigurationInTransaction(
        transaction,
        await lockNotificationConfiguration(transaction),
    )
    const runtime = await lockNotificationRuntime(transaction)
    const now = Date.now()
    const resolved = await reconcileAppIncidentsInTransaction(
        transaction,
        runtime.engine,
        now,
        installationId,
    )
    if (resolved === runtime.engine) return
    await writeNotificationRuntime(transaction, {
        ...runtime,
        engine: observeNotificationSignals(resolved, configuration, [], now, randomUUID),
    })
}

/**
 * Whether an app incident delivery may still be sent, with the payload to send. The incident must
 * exist in the state the delivery announces. A failure notice also needs the app to be running
 * with its grants, and for a host the owner's right to view hosts. A recovery needs only the
 * owner's right: the platform may end an incident because the app lost its grants.
 */
export async function authorizeAppIncidentDeliveryInTransaction(
    transaction: AuthTransaction,
    claim: NotificationDeliveryClaim,
    ownerPermissions: readonly PermissionKey[] | null,
): Promise<NotificationDeliveryClaim['payload'] | null> {
    const { payload } = claim
    if (payload.category !== 'app_incident' || payload.type === 'test') return payload
    const runtime = await readNotificationRuntime(transaction)
    const incident = runtime.engine.incidents.find(
        (candidate) =>
            candidate.id === payload.incidentId && candidate.resourceId === payload.resourceId,
    )
    const app = incident?.app
    if (!incident || !app) return null
    const recovery = payload.type === 'recovery'
    if (recovery !== (incident.recoveredAt !== null)) return null
    const host = app.resource
    if (host && ownerPermissions && !ownerPermissions.includes(PERMISSIONS.PROXY_HOSTS_VIEW))
        return null
    const facts = await readAppIncidentFacts(transaction, [incident])
    if (
        !recovery &&
        (!isOpenAppIncident(incident) || unkeepableReason(incident.app, facts) !== undefined)
    )
        return null
    if (!payload.app) return null
    // Only a notice that announced a host names it, and then by the host as it is now.
    const hostname = host && payload.app.resource ? facts.hostnames.get(host.proxyHostId) : null
    const { resource: _announced, ...shown } = payload.app
    return {
        ...payload,
        app: { ...shown, ...(hostname ? { resource: { type: 'proxyHost', hostname } } : {}) },
    }
}
