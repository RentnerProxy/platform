import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

type Native = (path: string, body: unknown) => Promise<{ status: number; body: unknown }>

export async function mintAppView(
    native: Native,
    installationId: string,
    generation: number,
    sessionId: string,
    origin: string,
) {
    const { status, body } = await native('/v1/frames/mint', {
        installationId,
        generation,
        sessionId,
        expiresAt: Date.now() + 120_000,
        origin,
    })
    assert.equal(status, 200, 'the manager mints a generation-bound app frame')
    const token = (body as { frameToken?: string }).frameToken
    assert.ok(token)
    return (operation: string, payload: unknown) =>
        native(`/v1/apps/${installationId}/${generation}/operations/${operation}`, {
            sessionId,
            idempotencyKey: randomUUID(),
            binding: { kind: 'frame', token, origin },
            payload,
        })
}
