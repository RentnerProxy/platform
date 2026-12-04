import type { AppEncryptionKeyring } from '@/lib/Auth/Types/encryption.types.ts'

export type { EncryptedSecret } from '@/lib/Auth/Types/encryption.types.ts'

export interface AppEncryptionState {
    readonly root: Uint8Array<ArrayBuffer>
    readonly keyring: Promise<AppEncryptionKeyring>
    readonly ready: Promise<void>
}
