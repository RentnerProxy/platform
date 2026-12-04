import '@tanstack/react-start/server-only'

import { initializeAppEncryption } from './Auth/Core/encryption.server.ts'
import { validateProductionEnvironment } from './env.server.ts'

let readiness: Promise<void> | undefined

/** Use the same startup check for the launcher and the framework's server entry. */
export function initializeProductionRuntime(): Promise<void> {
    if (process.env.NODE_ENV !== 'production') return Promise.resolve()
    return (readiness ??= initializeAppEncryption(validateProductionEnvironment()))
}
