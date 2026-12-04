import '@tanstack/react-start/server-only'

import { APP_ENCRYPTION_KEY_BYTES } from '@/config/auth-security.config.ts'
import {
    decryptAppSecret,
    encryptAppSecret,
    hasEncryptedSecretDimensions,
    importAppEncryptionKeyring,
} from '@/lib/Auth/app-encryption.ts'
import type {
    AppEncryptionKeyring,
    AppEncryptionPurpose,
    EncryptedSecret,
} from '@/lib/Auth/Types/encryption.types.ts'
import { getAppEncryptionKey } from '@/server/env.server.ts'
import { AuthDomainError } from './errors.server.ts'
import type { AppEncryptionState } from './Types/encryption.types.ts'

const textDecoder = new TextDecoder()
let appEncryption: AppEncryptionState | null = null

function unavailable(): AuthDomainError {
    return new AuthDomainError('service_unavailable', 'Secret encryption is unavailable.')
}

function cacheAppEncryption(key: Uint8Array): AppEncryptionState {
    const root = new Uint8Array(key)
    const keyring = importAppEncryptionKeyring(root).catch(() => {
        throw unavailable()
    })
    const ready = keyring.then(() => undefined)
    // Lazy raw-key callers can have no consumer for the crypto initialization promise.
    void ready.catch(() => undefined)
    appEncryption = { root, keyring, ready }
    return appEncryption
}

export function initializeAppEncryption(key: Uint8Array): Promise<void> {
    if (appEncryption) return appEncryption.ready
    if (key.byteLength !== APP_ENCRYPTION_KEY_BYTES) return Promise.reject(unavailable())
    return cacheAppEncryption(key).ready
}

function getAppEncryptionState(): AppEncryptionState | null {
    if (appEncryption) return appEncryption
    const key = getAppEncryptionKey()
    return key ? cacheAppEncryption(key) : null
}

export function getCachedAppEncryptionRoot(): Uint8Array | null {
    const root = getAppEncryptionState()?.root
    return root ? new Uint8Array(root) : null
}

async function getKeyring(): Promise<AppEncryptionKeyring> {
    const state = getAppEncryptionState()
    if (!state) throw unavailable()
    return state.keyring
}

export async function encryptSecret(
    plaintext: string,
    context: string,
    purpose: AppEncryptionPurpose = 'stored-secret',
): Promise<EncryptedSecret> {
    if (!plaintext || !context || context.length > 512) throw unavailable()

    try {
        return await encryptAppSecret(await getKeyring(), plaintext, context, purpose)
    } catch {
        throw unavailable()
    }
}

export async function decryptSecret(
    encrypted: EncryptedSecret,
    context: string,
    purpose: AppEncryptionPurpose = 'stored-secret',
): Promise<string> {
    if (!hasEncryptedSecretDimensions(encrypted) || !context || context.length > 512)
        throw unavailable()

    try {
        const plaintext = await decryptAppSecret(await getKeyring(), encrypted, context, purpose)
        return textDecoder.decode(plaintext)
    } catch {
        throw unavailable()
    }
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) {
        return null
    }

    try {
        const decoded = Buffer.from(value, 'base64url')
        return decoded.toString('base64url') === value ? new Uint8Array(decoded) : null
    } catch {
        return null
    }
}
