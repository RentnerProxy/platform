export interface EncryptedSecret {
    readonly ciphertext: Uint8Array
    readonly iv: Uint8Array
}

export type AppEncryptionPurpose = 'stored-secret' | 'event-cursor' | 'frame-rpc' | 'frame-asset'

export interface AppEncryptionKeyring {
    readonly legacy: CryptoKey
    readonly purposes: Readonly<Record<AppEncryptionPurpose, CryptoKey>>
}
