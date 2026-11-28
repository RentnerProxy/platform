import type { AppRuntimeJsonValue } from '@/server/AppRuntime/Types/authority.types.ts'
import type {
    LegacyFeatureDomain,
    LegacyFeatureHandoffSource,
    LegacyFeatureRefusalReason,
} from './legacy-handoff.types.ts'

/** Handoff sources by domain; a domain without one cannot begin a handoff. */
export type LegacyFeatureHandoffSources = Readonly<
    Partial<Record<LegacyFeatureDomain, LegacyFeatureHandoffSource>>
>

export type LegacyHandoffAbortReason = LegacyFeatureRefusalReason

/** Protocol 1.1.0 members of the status; only apps that require platform API 1.1.0 get them. */
export interface LegacyHandoffAvailability {
    /** Whether begin can answer for the domain without a not-found problem. */
    readonly offered: boolean
    /** The last abort of the calling installation for the domain, never its detail. */
    readonly refused: { readonly reason: LegacyHandoffAbortReason; readonly at: string } | null
}

/** App API v1 `LegacyHandoffStatus`: another holder is a conflict, never a state. */
export type LegacyHandoffStatus = (
    | { readonly domain: LegacyFeatureDomain; readonly state: 'platform' }
    | {
          readonly domain: LegacyFeatureDomain
          readonly state: 'exported'
          readonly digest: string
          readonly partCount: number
      }
    | { readonly domain: LegacyFeatureDomain; readonly state: 'committed'; readonly digest: string }
) &
    Partial<LegacyHandoffAvailability>

/** App API v1 `LegacyHandoffPart`. */
export interface LegacyHandoffPart {
    readonly sequence: number
    readonly part: AppRuntimeJsonValue
}

export type LegacyHandoffRequest =
    | { readonly operation: 'getLegacyHandoff'; readonly domain: LegacyFeatureDomain }
    | {
          readonly operation: 'beginLegacyHandoff'
          readonly domain: LegacyFeatureDomain
          /** The idempotency key, bound to the domain once begin succeeds. */
          readonly key: string
      }
    | {
          readonly operation: 'readLegacyHandoffPart'
          readonly domain: LegacyFeatureDomain
          readonly digest: string
          readonly sequence: number
      }
    | {
          readonly operation: 'commitLegacyHandoff'
          readonly domain: LegacyFeatureDomain
          readonly digest: string
          /** The idempotency key, bound to the domain and digest once commit succeeds. */
          readonly key: string
      }
    | {
          readonly operation: 'abortLegacyHandoff'
          readonly domain: LegacyFeatureDomain
          readonly digest: string
          readonly reason: LegacyHandoffAbortReason
          readonly detail?: string
          /** The idempotency key, bound to the domain, digest, reason and detail. */
          readonly key: string
      }
