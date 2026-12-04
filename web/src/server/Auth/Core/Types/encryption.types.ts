import type { AppEncryptionKeyring } from '@/lib/Auth/Types/encryption.types.ts'

export type { EncryptedSecret } from '@/lib/Auth/Types/encryption.types.ts'

export interface AppEncryptionState {
    readonly keyring: Promise<AppEncryptionKeyring>
    readonly ready: Promise<void>
}
