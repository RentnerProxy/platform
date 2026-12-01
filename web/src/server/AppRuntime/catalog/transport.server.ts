import '@tanstack/react-start/server-only'

import { z } from 'zod'
import {
    catalogInstallSchema,
    catalogLifecycleSchema,
    catalogSnapshotSchema,
    catalogTargetCheckSchema,
    sameCatalogLifecycle,
    sameCatalogRelease,
    type CatalogInstallInput,
    type CatalogLifecycleInput,
} from '@/lib/AppCatalog/contract.ts'
import type { AppRuntimeEnvironment } from '@/lib/ApplicationVersion/Types/app-requirements.types.ts'
import { appGenerationSchema } from '../contract.ts'
import { nativeAppRuntimeJson, uiProblems } from '../ui/transport.server.ts'

/** An install or lifecycle request, or its receipt, with an approval of up to 128 grants. */
export const APP_CATALOG_REQUEST_BYTES = 64 * 1024

/** The app manager retains at most this many raw stderr bytes per crash. */
const MAX_CRASH_STDERR_BYTES = 64 * 1024
// Each raw byte can take up to six bytes when serialized as an escaped JSON character.
const MAX_CRASH_LOG_RESPONSE_BYTES = 6 * MAX_CRASH_STDERR_BYTES + 256
const crashLogSchema = z.strictObject({
    generation: appGenerationSchema,
    stderr: z.string().max(MAX_CRASH_STDERR_BYTES),
})

export async function nativeCatalogCrashLog(installationId: string, signal: AbortSignal) {
    try {
        return await nativeAppRuntimeJson(
            crashLogSchema,
            '/v1/catalog/crash-log/' + installationId,
            signal,
            undefined,
            MAX_CRASH_LOG_RESPONSE_BYTES,
        )
    } catch (error) {
        if (error === uiProblems.missing) return null
        throw error
    }
}

export function nativeAppCatalog(signal: AbortSignal) {
    return nativeAppRuntimeJson(
        catalogSnapshotSchema,
        '/v1/catalog',
        signal,
        undefined,
        12 * 1024 * 1024,
    )
}

/** Ask the Rust app manager whether a target platform release would run each installed app. */
export function nativeCatalogTargetCheck(environment: AppRuntimeEnvironment, signal: AbortSignal) {
    return nativeAppRuntimeJson(
        catalogTargetCheckSchema,
        '/v1/catalog/target-check',
        signal,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(environment),
        },
        256 * 1024,
    )
}

export async function nativeCatalogLifecycle(input: CatalogLifecycleInput, signal: AbortSignal) {
    const result = await nativeAppRuntimeJson(
        catalogLifecycleSchema,
        '/v1/catalog/lifecycle',
        signal,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
        },
        APP_CATALOG_REQUEST_BYTES,
    )
    if (result.status !== 'pending' || !sameCatalogLifecycle(result, input))
        throw uiProblems.unavailable
    return result
}

export async function nativeCatalogInstall(input: CatalogInstallInput, signal: AbortSignal) {
    const result = await nativeAppRuntimeJson(
        catalogInstallSchema,
        '/v1/catalog/install',
        signal,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
        },
        APP_CATALOG_REQUEST_BYTES,
    )
    if (!sameCatalogRelease(result, input)) throw uiProblems.unavailable
    return result
}
