import { AES_GCM_IV_BYTES, APP_ENCRYPTION_KEY_BYTES } from '../../config/auth-security.config.ts'
import type {
    AppEncryptionKeyring,
    AppEncryptionPurpose,
    EncryptedSecret,
} from './Types/encryption.types.ts'

const textEncoder = new TextEncoder()
const keyDerivationSalt = textEncoder.encode('rentnerproxy:app-encryption:v1')
const storedSecretPrefix = Uint8Array.of(0x52, 0x50, 0x53, 0x45, 0x02)
const aesGcmTagBytes = 16
export const storedSecretCiphertextOverhead = storedSecretPrefix.byteLength + aesGcmTagBytes

function deriveEncryptionKey(key: CryptoKey, purpose: AppEncryptionPurpose): Promise<CryptoKey> {
    return crypto.subtle.deriveKey(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: keyDerivationSalt,
            info: textEncoder.encode(purpose),
        },
        key,
        { name: 'AES-GCM', length: APP_ENCRYPTION_KEY_BYTES * 8 },
        false,
        ['encrypt', 'decrypt'],
    )
}

export async function importAppEncryptionKeyring(
    root: Uint8Array<ArrayBuffer>,
): Promise<AppEncryptionKeyring> {
    const [legacy, hkdf] = await Promise.all([
        crypto.subtle.importKey('raw', root, 'AES-GCM', false, ['decrypt']),
        crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveKey']),
    ])
    const [storedSecret, eventCursor, frameRpc, frameAsset] = await Promise.all([
        deriveEncryptionKey(hkdf, 'stored-secret'),
        deriveEncryptionKey(hkdf, 'event-cursor'),
        deriveEncryptionKey(hkdf, 'frame-rpc'),
        deriveEncryptionKey(hkdf, 'frame-asset'),
    ])
    return {
        legacy,
        purposes: {
            'stored-secret': storedSecret,
            'event-cursor': eventCursor,
            'frame-rpc': frameRpc,
            'frame-asset': frameAsset,
        },
    }
}

export function hasEncryptedSecretDimensions({ iv, ciphertext }: EncryptedSecret): boolean {
    return iv.byteLength === AES_GCM_IV_BYTES && ciphertext.byteLength > aesGcmTagBytes
}

export async function encryptAppSecret(
    keyring: AppEncryptionKeyring,
    plaintext: string,
    context: string,
    purpose: AppEncryptionPurpose,
): Promise<EncryptedSecret> {
    const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
    const algorithm = { name: 'AES-GCM', iv, additionalData: textEncoder.encode(context) }
    const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt(
            algorithm,
            keyring.purposes[purpose],
            textEncoder.encode(plaintext),
        ),
    )
    if (purpose !== 'stored-secret') return { ciphertext, iv }

    const versioned = new Uint8Array(storedSecretPrefix.byteLength + ciphertext.byteLength)
    versioned.set(storedSecretPrefix)
    versioned.set(ciphertext, storedSecretPrefix.byteLength)
    return { ciphertext: versioned, iv }
}

export async function decryptAppSecret(
    keyring: AppEncryptionKeyring,
    encrypted: EncryptedSecret,
    context: string,
    purpose: AppEncryptionPurpose,
): Promise<ArrayBuffer> {
    const algorithm = {
        name: 'AES-GCM',
        iv: new Uint8Array(encrypted.iv),
        additionalData: textEncoder.encode(context),
    }
    const ciphertext = new Uint8Array(encrypted.ciphertext)
    if (purpose !== 'stored-secret')
        return crypto.subtle.decrypt(algorithm, keyring.purposes[purpose], ciphertext)

    if (
        ciphertext.byteLength > storedSecretCiphertextOverhead &&
        storedSecretPrefix.every((byte, index) => byte === ciphertext[index])
    ) {
        try {
            return await crypto.subtle.decrypt(
                algorithm,
                keyring.purposes['stored-secret'],
                ciphertext.subarray(storedSecretPrefix.byteLength),
            )
        } catch {
            // A legacy ciphertext can start with the marker. Verify its entire original byte sequence.
        }
    }

    return crypto.subtle.decrypt(algorithm, keyring.legacy, ciphertext)
}
