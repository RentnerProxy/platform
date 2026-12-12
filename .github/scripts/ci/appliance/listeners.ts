import assert from 'node:assert/strict'
import { waitForSmoke } from '../../../../scripts/smoke/wait.ts'
import type { SmokeWaitOptions } from '../../../../scripts/smoke/Types/wait.types.ts'

export function listenerAddresses(procNet: string, port: number): string[] {
    const portHex = port.toString(16).toUpperCase().padStart(4, '0')
    return procNet
        .split(/\r?\n/u)
        .map((line) => line.trim().split(/\s+/u))
        .filter((fields) => fields.length >= 4 && fields[3] === '0A')
        .map((fields) => fields[1]!.split(':'))
        .filter(([, localPort]) => localPort === portHex)
        .map(([address]) => address!)
}

function hasLoopbackListener(procNet: string, port: number): boolean {
    const listeners = listenerAddresses(procNet, port)
    for (const address of listeners) {
        assert.ok(
            address === '0100007F' ||
                address === '0000000000000000FFFF00000100007F' ||
                address === '00000000000000000000000001000000',
            'non-loopback listener found on port ' + port,
        )
    }
    return listeners.length > 0
}

export function assertLoopbackListeners(procNet: string, port: number): void {
    assert.ok(hasLoopbackListener(procNet, port), 'expected a listener on loopback port ' + port)
}

export async function waitForLoopbackListeners(
    readSockets: () => Promise<string>,
    ports: readonly number[],
    clock: Pick<SmokeWaitOptions, 'now' | 'sleep'> = {},
): Promise<void> {
    let missing = ports
    await waitForSmoke(
        async () => {
            const snapshot = await readSockets()
            missing = ports.filter((port) => !hasLoopbackListener(snapshot, port))
            return missing.length === 0
        },
        {
            ...clock,
            timeoutMs: 30_000,
            intervalMs: 500,
            retryOnError: () => false,
            timeoutError: () =>
                new Error('timed out waiting for loopback ports ' + missing.join(', ')),
        },
    )
}
