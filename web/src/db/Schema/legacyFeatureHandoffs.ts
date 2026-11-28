import { sql } from 'drizzle-orm'
import { check, index, integer, primaryKey, timestamp, varchar } from 'drizzle-orm/pg-core'

import { appRuntimeInstallations } from './appRuntime.ts'
import { rentnerProxySchema } from './base.ts'
import { bytea } from './columns.ts'
import {
    LEGACY_HANDOFF_ABORT_DETAIL_MAX_LENGTH,
    LEGACY_HANDOFF_ABORT_REASONS,
} from '../../config/legacy-handoff.config.ts'

/**
 * One row per built-in feature domain that left platform ownership. No row means platform owns
 * the domain; `exported` fences platform workers until the app commits or the handoff is aborted.
 */
export const legacyFeatureHandoffs = rentnerProxySchema.table(
    'legacy_feature_handoffs',
    {
        domain: varchar('domain', { length: 32 }).primaryKey(),
        installationId: varchar('installation_id', { length: 64 })
            .notNull()
            .references(() => appRuntimeInstallations.id),
        state: varchar('state', { enum: ['exported', 'committed'], length: 9 }).notNull(),
        digest: varchar('digest', { length: 64 }).notNull(),
        partCount: integer('part_count').notNull(),
        exportedAt: timestamp('exported_at', { withTimezone: true }).notNull().defaultNow(),
        committedAt: timestamp('committed_at', { withTimezone: true }),
    },
    (table) => [
        check(
            'legacy_feature_handoffs_domain_check',
            sql`${table.domain} in ('monitoring', 'docker-discovery', 'load-balancer', 'dns', 'oidc', 'crowdsec')`,
        ),
        check(
            'legacy_feature_handoffs_state_check',
            sql`${table.state} in ('exported', 'committed')`,
        ),
        check('legacy_feature_handoffs_digest_check', sql`${table.digest} ~ '^[a-f0-9]{64}$'`),
        check(
            'legacy_feature_handoffs_part_count_check',
            sql`${table.partCount} between 0 and 1024`,
        ),
        check(
            'legacy_feature_handoffs_commit_check',
            sql`(${table.state} = 'committed') = (${table.committedAt} is not null)`,
        ),
    ],
)

/** Encrypted snapshot parts of an exported handoff; they are deleted on commit or abort. */
export const legacyFeatureHandoffParts = rentnerProxySchema.table(
    'legacy_feature_handoff_parts',
    {
        domain: varchar('domain', { length: 32 }).notNull(),
        sequence: integer('sequence').notNull(),
        sha256: varchar('sha256', { length: 64 }).notNull(),
        ciphertext: bytea('ciphertext').notNull(),
        iv: bytea('iv').notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.domain, table.sequence] }),
        check(
            'legacy_feature_handoff_parts_sequence_check',
            sql`${table.sequence} between 0 and 1023`,
        ),
        check('legacy_feature_handoff_parts_sha256_check', sql`${table.sha256} ~ '^[a-f0-9]{64}$'`),
        check('legacy_feature_handoff_parts_iv_check', sql`octet_length(${table.iv}) = 12`),
    ],
)

/**
 * Accepted idempotency keys of App API begin, commit and abort requests. A key reused with other input is
 * a conflict; the journal itself makes a retry with the same input return the recorded state.
 */
export const legacyFeatureHandoffRequests = rentnerProxySchema.table(
    'legacy_feature_handoff_requests',
    {
        installationId: varchar('installation_id', { length: 64 })
            .notNull()
            .references(() => appRuntimeInstallations.id, { onDelete: 'cascade' }),
        actor: varchar('actor', { length: 64 }).notNull(),
        operation: varchar('operation', {
            enum: ['begin', 'commit', 'abort'],
            length: 6,
        }).notNull(),
        key: varchar('idempotency_key', { length: 64 }).notNull(),
        fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.installationId, table.actor, table.operation, table.key] }),
        index('legacy_feature_handoff_requests_installation_time_idx').on(
            table.installationId,
            table.createdAt,
        ),
        check(
            'legacy_feature_handoff_requests_operation_check',
            sql`${table.operation} in ('begin', 'commit', 'abort')`,
        ),
        check(
            'legacy_feature_handoff_requests_fingerprint_check',
            sql`${table.fingerprint} ~ '^[a-f0-9]{64}$'`,
        ),
    ],
)

/**
 * The last abort of an installation for a domain: why the app refused the export and when. It stays
 * visible to administrators and to the app after the abort, and a commit clears it. The detail is
 * the app's own text for administrators and is shown only as escaped plain text.
 */
export const legacyFeatureHandoffRefusals = rentnerProxySchema.table(
    'legacy_feature_handoff_refusals',
    {
        installationId: varchar('installation_id', { length: 64 })
            .notNull()
            .references(() => appRuntimeInstallations.id, { onDelete: 'cascade' }),
        domain: varchar('domain', { length: 32 }).notNull(),
        reason: varchar('reason', { enum: LEGACY_HANDOFF_ABORT_REASONS, length: 20 }).notNull(),
        detail: varchar('detail', { length: LEGACY_HANDOFF_ABORT_DETAIL_MAX_LENGTH }),
        refusedAt: timestamp('refused_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.installationId, table.domain] }),
        check(
            'legacy_feature_handoff_refusals_domain_check',
            sql`${table.domain} in ('monitoring', 'docker-discovery', 'load-balancer', 'dns', 'oidc', 'crowdsec')`,
        ),
        check(
            'legacy_feature_handoff_refusals_reason_check',
            sql`${table.reason} in ('invalidExport', 'unsupportedFormat', 'importFailed', 'other')`,
        ),
    ],
)
