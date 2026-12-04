import { beforeAll, describe, expect, test } from 'bun:test'
import { createDecipheriv, hkdfSync } from 'node:crypto'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    decryptSecret,
    encryptSecret,
    getCachedAppEncryptionRoot,
    initializeAppEncryption,
} from '@/server/Auth/Core/encryption.server.ts'

const root = Buffer.alloc(32, 7)
const prefix = Buffer.from('5250534502', 'hex')
const purposes = ['stored-secret', 'event-cursor', 'frame-rpc', 'frame-asset'] as const

describe('authentication secret encryption', () => {
    beforeAll(async () => {
        const startupRoot = new Uint8Array(root)
        const ready = initializeAppEncryption(startupRoot)
        startupRoot.fill(0)
        await ready
    })

    test('round-trips a versioned secret with authenticated context and a fresh IV', async () => {
        const context = 'user:user-1:totp'
        const encrypted = await encryptSecret('totp-secret-value', context)
        const encryptedAgain = await encryptSecret('totp-secret-value', context)

        expect(encrypted.iv).toHaveLength(12)
        expect(encrypted.ciphertext.subarray(0, prefix.byteLength)).toEqual(new Uint8Array(prefix))
        expect(encryptedAgain.iv).not.toEqual(encrypted.iv)
        expect(encryptedAgain.ciphertext).not.toEqual(encrypted.ciphertext)
        expect(await decryptSecret(encrypted, context)).toBe('totp-secret-value')
    })

    test('reads legacy raw-root ciphertext, including a stored ciphertext with a matching prefix', async () => {
        const context = 'user:legacy:totp'
        const legacy = {
            iv: Buffer.from('030303030303030303030303', 'hex'),
            ciphertext: Buffer.from(
                '499bc462395173361534337198329c7e8848464530589c7c2e132678dc2a180d8cb9',
                'hex',
            ),
        }
        const collidingLegacy = {
            iv: Buffer.from('000000000000000000000645', 'hex'),
            ciphertext: Buffer.from(
                '525053450257a50340330b0eb28fa5cfe112fd5b92f14663511ea6376e47d2c991e7350b260beb44',
                'hex',
            ),
        }

        expect(await decryptSecret(legacy, context)).toBe('legacy-totp-secret')
        expect(await decryptSecret(collidingLegacy, context)).toBe('g14pe-legacy-totp-secret')
        await expect(decryptSecret(legacy, context, 'event-cursor')).rejects.toMatchObject({
            code: 'service_unavailable',
        })
        await expect(
            decryptSecret(
                { ...legacy, ciphertext: Buffer.concat([prefix, legacy.ciphertext]) },
                context,
            ),
        ).rejects.toMatchObject({ code: 'service_unavailable' })
    })

    test.each(purposes)('derives an independent AES key for %s', async (purpose) => {
        const context = 'shared-context'
        const plaintext = 'shared-plaintext'
        const encrypted = await encryptSecret(plaintext, context, purpose)
        const ciphertext = encrypted.ciphertext.subarray(
            purpose === 'stored-secret' ? prefix.byteLength : 0,
        )
        const referenceKey = hkdfSync('sha256', root, 'rentnerproxy:app-encryption:v1', purpose, 32)
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(referenceKey), encrypted.iv)
        decipher.setAAD(Buffer.from(context))
        decipher.setAuthTag(ciphertext.subarray(-16))

        expect(encrypted.iv).toHaveLength(12)
        expect(ciphertext).toHaveLength(plaintext.length + 16)
        expect(
            Buffer.concat([
                decipher.update(ciphertext.subarray(0, -16)),
                decipher.final(),
            ]).toString(),
        ).toBe(plaintext)
        expect(await decryptSecret(encrypted, context, purpose)).toBe(plaintext)

        await Promise.all(
            purposes
                .filter((other) => other !== purpose)
                .map(async (other) => {
                    await expect(decryptSecret(encrypted, context, other)).rejects.toMatchObject({
                        code: 'service_unavailable',
                    })
                }),
        )
    })

    test('rejects marker, ciphertext, IV, and context tampering', async () => {
        const context = 'user:user-2:totp'
        const encrypted = await encryptSecret('recovery-secret', context)
        const markerTampered = new Uint8Array(encrypted.ciphertext)
        markerTampered[4] = 3
        const ciphertextTampered = new Uint8Array(encrypted.ciphertext)
        ciphertextTampered[5] = (ciphertextTampered[5] ?? 0) ^ 1
        const ivTampered = new Uint8Array(encrypted.iv)
        ivTampered[0] = (ivTampered[0] ?? 0) ^ 1

        await Promise.all([
            expect(
                decryptSecret({ ...encrypted, ciphertext: markerTampered }, context),
            ).rejects.toMatchObject({ code: 'service_unavailable' }),
            expect(
                decryptSecret({ ...encrypted, ciphertext: ciphertextTampered }, context),
            ).rejects.toMatchObject({ code: 'service_unavailable' }),
            expect(decryptSecret({ ...encrypted, iv: ivTampered }, context)).rejects.toMatchObject({
                code: 'service_unavailable',
            }),
            expect(decryptSecret(encrypted, 'user:user-2:other-context')).rejects.toMatchObject({
                code: 'service_unavailable',
            }),
        ])
    })

    test('protects the process root from caller mutation and reinitialization', async () => {
        const exposed = getCachedAppEncryptionRoot()
        expect(exposed).toEqual(new Uint8Array(root))
        exposed?.fill(0)
        await initializeAppEncryption(Buffer.alloc(32, 8))
        expect(getCachedAppEncryptionRoot()).toEqual(new Uint8Array(root))
    })

    test.each(['startup', 'lazy', 'startup-import-failure', 'lazy-derive-failure'])(
        'handles the process keyring in %s mode',
        async (mode) => {
            const directory = await mkdtemp(join(tmpdir(), 'rentnerproxy-app-encryption-'))
            const keyFile = join(directory, 'key')
            try {
                await writeFile(keyFile, `${root.toString('base64')}\n`)
                const child = Bun.spawn(
                    [
                        process.execPath,
                        '--no-env-file',
                        '-e',
                        `
                        import { spyOn } from 'bun:test'
                        import assert from 'node:assert/strict'
                        import { unlinkSync } from 'node:fs'
                        import { getAppEncryptionKey } from './server/env.server.ts'
                        import {
                            decryptSecret,
                            encryptSecret,
                            getCachedAppEncryptionRoot,
                            initializeAppEncryption,
                        } from './server/Auth/Core/encryption.server.ts'

                        const [, mode, keyFile] = process.argv
                        const key = Buffer.alloc(32, 7)
                        const imports = spyOn(crypto.subtle, 'importKey')
                        const derives = spyOn(crypto.subtle, 'deriveKey')
                        delete process.env.APP_ENCRYPTION_KEY
                        delete process.env.APP_ENCRYPTION_KEY_FILE
                        assert.equal(getCachedAppEncryptionRoot(), null)
                        await assert.rejects(encryptSecret('secret', 'context'), {
                            code: 'service_unavailable',
                        })

                        process.env.APP_ENCRYPTION_KEY_FILE = keyFile
                        if (mode === 'startup-import-failure') {
                            imports.mockRejectedValue(new Error('synthetic import failure'))
                            const ready = initializeAppEncryption(getAppEncryptionKey())
                            assert.equal(initializeAppEncryption(key), ready)
                            await assert.rejects(ready, { code: 'service_unavailable' })
                            await assert.rejects(encryptSecret('secret', 'context'), {
                                code: 'service_unavailable',
                            })
                            assert.equal(imports.mock.calls.length, 2)
                            process.exit(0)
                        }
                        if (mode === 'lazy-derive-failure') {
                            derives.mockRejectedValue(new Error('synthetic derive failure'))
                            assert.deepEqual(getCachedAppEncryptionRoot(), new Uint8Array(key))
                            await Bun.sleep(0)
                            await assert.rejects(encryptSecret('secret', 'context'), {
                                code: 'service_unavailable',
                            })
                            assert.equal(imports.mock.calls.length, 2)
                            assert.equal(derives.mock.calls.length, 4)
                            process.exit(0)
                        }
                        if (mode === 'startup') {
                            const ready = initializeAppEncryption(getAppEncryptionKey())
                            assert.equal(imports.mock.calls.length, 2)
                            assert.equal(initializeAppEncryption(key), ready)
                            unlinkSync(keyFile)
                            await ready
                        }

                        const [stored, cursor] = await Promise.all([
                            encryptSecret('secret', 'context'),
                            encryptSecret('cursor', 'context', 'event-cursor'),
                        ])
                        if (mode === 'lazy') unlinkSync(keyFile)
                        assert.deepEqual(getCachedAppEncryptionRoot(), new Uint8Array(key))
                        assert.equal(await decryptSecret(stored, 'context'), 'secret')
                        assert.equal(await decryptSecret(cursor, 'context', 'event-cursor'), 'cursor')
                        assert.equal(imports.mock.calls.length, 2)
                        assert.equal(derives.mock.calls.length, 4)
                    `,
                        mode,
                        keyFile,
                    ],
                    {
                        cwd: fileURLToPath(new URL('../../../..', import.meta.url)),
                        stderr: 'pipe',
                    },
                )
                const [stderr, code] = await Promise.all([
                    new Response(child.stderr).text(),
                    child.exited,
                ])
                expect(code, stderr).toBe(0)
            } finally {
                await rm(keyFile, { force: true })
                await rmdir(directory)
            }
        },
    )
})
