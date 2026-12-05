import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import {
    backgroundDistribution,
    backgroundResourceEvidence,
    backgroundRecoveryBaseline,
    backgroundFailureDiagnostic,
    parseBackgroundOptions,
} from '../../../../../../scripts/runtime-scale/background.ts'
import { startBackgroundNotificationReceivers } from '../../../../../../scripts/runtime-scale/background-receivers.ts'
import { sendNotificationEmailService } from '../../../../server/Mail/mail.service.ts'
import { deliverNotification } from '../../../../server/Notifications/delivery.service.ts'
import { startBackgroundDockerEngine } from '../../../../../../scripts/runtime-scale/background-discovery.ts'
import type { BackgroundResourceSample } from '../../../../../../scripts/runtime-scale/Types/background.types.ts'
import type { NotificationPayload } from '../../../../lib/Notifications/Types/notifications.types.ts'
import type {
    ComponentRecoveryDependencies,
    ComponentRecoverySnapshot,
} from '../../../../../../scripts/runtime-reliability/Types/component-recovery.types.ts'

function ownerSnapshot(webTicks = '1', startedAt = 'original'): ComponentRecoverySnapshot {
    return {
        running: true,
        startedAt,
        processes: [
            { pid: 10, startTicks: webTicks, uid: 10002, role: 'web', state: 'S' },
            { pid: 11, startTicks: '2', uid: 10001, role: 'controller', state: 'S' },
            { pid: 12, startTicks: '3', uid: 10001, role: 'caddy', state: 'S' },
        ],
    }
}

function baselineFixture(states: ComponentRecoverySnapshot[]) {
    let now = 0
    const signals: unknown[] = []
    const dependencies: ComponentRecoveryDependencies = {
        snapshot: async () => (states.length > 1 ? states.shift() : states[0]),
        ready: async () => true,
        signal: async (target) => {
            signals.push(target)
        },
        start: async () => {
            throw new Error('No baseline may start the appliance')
        },
        now: () => now,
        sleep: async (milliseconds) => {
            now += milliseconds
        },
        timeoutError: (label) => new Error(label),
    }
    return {
        dependencies,
        signals,
        advance: (milliseconds: number) => {
            now += milliseconds
        },
    }
}

test('recovery baseline waits for missing or dead owners before a separate fault is injected', async () => {
    const missing = ownerSnapshot()
    missing.processes = missing.processes.filter((process) => process.role !== 'web')
    const zombie = ownerSnapshot()
    zombie.processes[0]!.state = 'Z'
    const f = baselineFixture([missing, zombie, ownerSnapshot('10'), ownerSnapshot('10')])
    expect(await backgroundRecoveryBaseline(f.dependencies)).toEqual(ownerSnapshot('10'))
    expect(f.signals).toEqual([])
    await expect(
        backgroundRecoveryBaseline(baselineFixture([missing]).dependencies, 500),
    ).rejects.toThrow('stable background recovery baseline')
})

test('recovery baseline rechecks the same owners after readiness and rejects duplicate or restarted ownership', async () => {
    const f = baselineFixture([
        ownerSnapshot(),
        ownerSnapshot('10'),
        ownerSnapshot('10'),
        ownerSnapshot('10'),
    ])
    expect(await backgroundRecoveryBaseline(f.dependencies)).toEqual(ownerSnapshot('10'))
    const duplicate = ownerSnapshot()
    duplicate.processes.push({ ...duplicate.processes[2]!, pid: 13 })
    await expect(
        backgroundRecoveryBaseline(baselineFixture([duplicate]).dependencies),
    ).rejects.toThrow('duplicate caddy owners')
    await expect(
        backgroundRecoveryBaseline(
            baselineFixture([ownerSnapshot(), ownerSnapshot('10', 'replacement')]).dependencies,
        ),
    ).rejects.toThrow('retain appliance identity')
})

test('a late successful readiness response cannot extend the recovery baseline budget', async () => {
    const f = baselineFixture([ownerSnapshot()])
    f.dependencies.ready = async () => {
        f.advance(501)
        return true
    }
    await expect(backgroundRecoveryBaseline(f.dependencies, 500)).rejects.toThrow(
        'stable background recovery baseline',
    )
})

test('failure diagnostics export only static source frames and a declared owner role', () => {
    const error = new assert.AssertionError({
        actual: 0,
        expected: 1,
        operator: 'strictEqual',
        message: 'component recovery requires one controller process',
    })
    error.stack =
        'private-token-value\n at owner (/private/component-recovery.ts:20:12)\n at recover (/private/component-recovery.ts:73:27)\n at run (C:\\private\\background-run.ts:310:19)\n at driver (/private/credentials.ts:1:1)'
    expect(backgroundFailureDiagnostic(error)).toEqual({
        role: 'controller',
        frames: [
            'component-recovery.ts:20:12',
            'component-recovery.ts:73:27',
            'background-run.ts:310:19',
        ],
    })
    expect(JSON.stringify(backgroundFailureDiagnostic(error))).not.toContain('private')
    expect(backgroundFailureDiagnostic(new Error('password=never-export'))).toEqual({ frames: [] })
    expect(backgroundFailureDiagnostic('token=never-export')).toEqual({ frames: [] })
    const extended = new Error('password=never-export')
    extended.stack =
        'private-token\n at stage (/private/background-extended.ts:64:9)\n at replay (C:\\private\\background-recovery.ts:90:5)\n at fake (/private/not-background-extended.ts:1:1)\n at fake (/private/background-extended.tsx:1:1)'
    expect(backgroundFailureDiagnostic(extended)).toEqual({
        frames: ['background-extended.ts:64:9', 'background-recovery.ts:90:5'],
    })
    expect(JSON.stringify(backgroundFailureDiagnostic(extended))).not.toContain('private')
})

test('bounded recovery options reject retired scheduler workload flags', () => {
    expect(parseBackgroundOptions([])).toMatchObject({ durationSeconds: 120 })
    expect(parseBackgroundOptions(['--extended-recovery', 'true']).extendedRecovery).toBe(true)
    for (const args of [
        ['--policies', '100'],
        ['--profile', 'mixed'],
        ['--duration-seconds', '1800'],
    ])
        expect(() => parseBackgroundOptions(args)).toThrow()
    expect(
        backgroundDistribution(Array.from({ length: 10 }, (_, index) => index + 1)),
    ).toMatchObject({
        count: 10,
        p95: 10,
        max: 10,
    })
})

function resource(
    index: number,
    generation = 'same',
    kind: BackgroundResourceSample['kind'] = 'continuous',
): BackgroundResourceSample {
    return {
        kind,
        generation,
        warmup: false,
        sample: {
            elapsedSeconds: index * 5,
            phase: kind,
            memoryBytes: 100,
            cpuPercent: 1,
            pids: 20,
            postgresConnections: 10,
            webFds: 3,
            controllerFds: 3,
            caddyFds: 3,
            restartCount: 0,
            oomKilled: false,
        },
    }
}

test('Docker bursts use deterministic events and bounded inventory while requiring stream reconnects', async () => {
    const engine = startBackgroundDockerEngine(397)
    const other = startBackgroundDockerEngine(397)
    try {
        expect(engine.events).toEqual(other.events)
        expect(new Set(engine.events.map((item) => item.Actor.ID)).size).toBe(8)
        const base = `http://127.0.0.1:${engine.server.port}/v1.47`
        const inventory = (await (await fetch(base + '/containers/json')).json()) as {
            Id: string
        }[]
        expect(inventory).toHaveLength(8)
        for (let index = 0; index < 3; index++) {
            // oxlint-disable-next-line no-await-in-loop -- Each closed stream establishes one actual reconnect boundary.
            const text = await (await fetch(base + '/events')).text()
            expect(text.trim().split('\n')).toHaveLength(64)
        }
        const last = await fetch(base + '/events')
        const reader = last.body!.getReader()
        const chunk = await reader.read()
        expect(new TextDecoder().decode(chunk.value).trim().split('\n')).toHaveLength(64)
        await reader.cancel()
        expect(engine.stats()).toMatchObject({ streams: 4, emitted: 256, inventoryCount: 8 })
    } finally {
        await engine.stop()
        await other.stop()
    }
})

test('continuous evidence requires sufficient elapsed time in the same process; recovered samples cannot fill its gaps', () => {
    expect(backgroundResourceEvidence([])).toMatchObject({
        status: 'insufficient',
        trendEvidence: 'insufficient',
        stabilityClaimed: false,
    })
    expect(
        backgroundResourceEvidence(Array.from({ length: 8 }, (_, index) => resource(index))),
    ).toMatchObject({ status: 'met', trendEvidence: 'comparable' })
    expect(
        backgroundResourceEvidence(
            Array.from({ length: 8 }, (_, index) => resource(index, String(index))),
        ),
    ).toMatchObject({ trendEvidence: 'insufficient', processGenerations: 8 })
    expect(
        backgroundResourceEvidence(
            Array.from({ length: 8 }, (_, index) => resource(index, 'same', 'recovered')),
        ),
    ).toMatchObject({ continuous: 0, recovered: 8, trendEvidence: 'insufficient' })
    const exceeded = resource(1)
    exceeded.sample.memoryBytes = 1024 ** 3 + 1
    expect(backgroundResourceEvidence([exceeded]).status).toBe('unmet')
    const missing = resource(0)
    missing.sample.webFds = NaN
    expect(backgroundResourceEvidence([missing])).toMatchObject({
        status: 'insufficient',
        missingTelemetry: 1,
    })
    expect(
        backgroundResourceEvidence(Array.from({ length: 8 }, () => resource(0))).trendEvidence,
    ).toBe('insufficient')
})

test('private slow receivers exercise production SMTP/webhook sends and deduplicate retry effects', async () => {
    const original = process.env.PUBLIC_ORIGIN
    process.env.PUBLIC_ORIGIN = 'https://fixture.invalid'
    const receiver = await startBackgroundNotificationReceivers()
    const payload: NotificationPayload = {
        schemaVersion: 1,
        id: '397-receipt',
        incidentId: '397-incident',
        type: 'incident',
        category: 'ddns',
        severity: 'error',
        resourceId: 'fixture',
        code: 'ddns_update_failed',
        occurredAt: '2026-11-11T00:00:00Z',
        startedAt: '2026-11-11T00:00:00Z',
        failures: 1,
    }
    receiver.receiverIdentity.set(createHash('sha256').update(payload.id).digest('hex'), payload.id)
    try {
        const destination = {
            kind: 'webhook' as const,
            url: `http://127.0.0.1:${receiver.webhook.port}/`,
            authorizationToken: null,
            allowedPrivateCidrs: ['127.0.0.1/32'],
        }
        expect(await deliverNotification(destination, payload)).toEqual({ success: true })
        expect(await deliverNotification(destination, payload)).toEqual({ success: true })
        const createClient = receiver.createMailClient
        expect(
            await sendNotificationEmailService(['accepted@fixture.invalid'], payload, undefined, {
                createClient,
            }),
        ).toEqual({ success: true })
        expect(
            await sendNotificationEmailService(['permanent@fixture.invalid'], payload, undefined, {
                createClient,
            }),
        ).toMatchObject({ success: false, retryable: false })
        expect(receiver.accepted.size).toBe(1)
        expect(receiver.receiverAttempts.get(payload.id)).toBe(3)
    } finally {
        await receiver.close()
        if (original === undefined) delete process.env.PUBLIC_ORIGIN
        else process.env.PUBLIC_ORIGIN = original
    }
}, 20000)
