import { expect, test } from 'bun:test'
import {
    assertLoopbackListeners,
    waitForLoopbackListeners,
} from '../../../../../../.github/scripts/ci/appliance/listeners.ts'

const api = '0: 0100007F:46A0 00000000:0000 0A'
const metrics = '1: 00000000000000000000000001000000:17AC 00000000:0000 0A'
const wildcard = '2: 00000000:17AC 00000000:0000 0A'
const ports = [18080, 6060]

function fakeClock() {
    let time = 0
    return {
        now: () => time,
        sleep: async (ms: number) => {
            time += ms
        },
    }
}

test('requires the API and metrics listeners in the same socket snapshot', async () => {
    const snapshots = [api, metrics, [api, metrics].join('\n')]
    await waitForLoopbackListeners(async () => snapshots.shift() ?? '', ports, fakeClock())
    expect(snapshots).toHaveLength(0)
})

test('reports the missing port at the deadline and keeps immediate checks strict', async () => {
    const clock = fakeClock()
    const connecting = metrics.replace(/0A$/u, '02')
    await expect(
        waitForLoopbackListeners(async () => [api, connecting].join('\n'), ports, clock),
    ).rejects.toThrow('timed out waiting for loopback ports 6060')
    expect(clock.now()).toBe(30_000)
    expect(() => assertLoopbackListeners(api, 6060)).toThrow('expected a listener')
})

test('rejects any non-loopback bind even while another port is missing', async () => {
    const clock = fakeClock()
    await expect(
        waitForLoopbackListeners(async () => [metrics, wildcard].join('\n'), ports, clock),
    ).rejects.toThrow('non-loopback listener found on port 6060')
    expect(clock.now()).toBe(0)
})

test('propagates socket inspection failures immediately', async () => {
    const clock = fakeClock()
    const failure = new Error('docker exec failed')
    await expect(
        waitForLoopbackListeners(() => Promise.reject(failure), ports, clock),
    ).rejects.toBe(failure)
    expect(clock.now()).toBe(0)
})
