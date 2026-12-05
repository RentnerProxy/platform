// oxlint-disable no-await-in-loop -- Ownership proof requires ordered census/readiness checks within one deadline.
import { memoryResourceEvidence } from '../runtime-reliability/resource-probe.ts'
import assert from 'node:assert/strict'
import { parseReliabilityOptions } from '../runtime-reliability/control.ts'
import { resourceLimits } from '../runtime-reliability/control.config.ts'
import type { BackgroundOptions, BackgroundResourceSample } from './Types/background.types.ts'
import type {
    ComponentRecoveryDependencies,
    ComponentRecoverySnapshot,
} from '../runtime-reliability/Types/component-recovery.types.ts'

/** Confirm live, stable owners before injecting a separate component fault. */
export async function backgroundRecoveryBaseline(
    dependencies: ComponentRecoveryDependencies,
    timeoutMs: number = backgroundSlo.recoveryMs,
): Promise<ComponentRecoverySnapshot> {
    const now = dependencies.now ?? (() => performance.now())
    const sleep = dependencies.sleep ?? Bun.sleep
    const deadline = now() + timeoutMs
    let startedAt: string | undefined
    /** Reject duplicate or replaced appliance owners and return an identity only when every required process is live. */
    const generation = (snapshot: ComponentRecoverySnapshot) => {
        assert.equal(snapshot.running, true, 'Baseline must retain the running appliance')
        startedAt ??= snapshot.startedAt
        assert.equal(snapshot.startedAt, startedAt, 'Baseline must retain appliance identity')
        let live = true
        const owners = (['web', 'controller', 'caddy'] as const).map((role) => {
            const matches = snapshot.processes.filter((process) => process.role === role)
            assert.ok(matches.length <= 1, 'Baseline rejects duplicate ' + role + ' owners')
            const owner = matches[0]
            if (!owner || owner.state === 'Z' || owner.state === 'X') live = false
            return owner ? [role, owner.pid, owner.startTicks] : null
        })
        return live ? JSON.stringify(owners) : undefined
    }
    while (now() <= deadline) {
        const before = await dependencies.snapshot()
        const expected = before && generation(before)
        if (expected && (await dependencies.ready())) {
            const after = await dependencies.snapshot()
            if (after && generation(after) === expected && now() <= deadline) return after
        }
        const remaining = deadline - now()
        if (remaining <= 0) break
        await sleep(Math.min(250, remaining))
    }
    throw dependencies.timeoutError('stable background recovery baseline')
}

/** Export at most four static source frames and a fixed owner role; never expose arbitrary error messages, paths, or payloads. */
export function backgroundFailureDiagnostic(error: unknown) {
    if (!(error instanceof Error)) return { frames: [] as string[] }
    const frames = [
        ...(error.stack ?? '').matchAll(
            /[\\/](background-run|background|background-extended|background-recovery|component-recovery)\.ts:(\d{1,7}):(\d{1,7})\b/gu,
        ),
    ].map((match) => match[1] + '.ts:' + match[2] + ':' + match[3])
    const role =
        error instanceof assert.AssertionError
            ? (['web', 'controller', 'caddy'] as const).find(
                  (candidate) =>
                      error.message.startsWith(
                          'component recovery requires one ' + candidate + ' process',
                      ) ||
                      error.message.startsWith('recovered ' + candidate + ' owner must be live') ||
                      error.message.startsWith(
                          'Baseline rejects duplicate ' + candidate + ' owners',
                      ),
              )
            : undefined
    return { frames: [...new Set(frames)].slice(0, 4), ...(role ? { role } : {}) }
}

/** A replay comparison is meaningful only after nonempty, one-to-one durable audit effects. */
export function assertCertificateReplayEvidence(evidence: {
    cursor: string | null | undefined
    receiptIds: readonly string[]
    auditIds: readonly string[]
    auditEventIds: readonly string[]
}) {
    assert.ok(
        evidence.cursor && evidence.receiptIds.length > 0,
        'Actual controller events are required to establish replay evidence',
    )
    assert.ok(
        evidence.auditIds.length > 0,
        'Nonempty actual certificate audit effects are required to establish replay evidence',
    )
    assert.equal(
        evidence.auditIds.length,
        evidence.auditEventIds.length,
        'Every observed audit row must carry its event identity',
    )
    assert.equal(
        new Set(evidence.auditEventIds).size,
        evidence.auditEventIds.length,
        'Every certificate event has at most one audit effect',
    )
    assert.deepEqual(
        [...evidence.auditEventIds].toSorted(),
        [...evidence.receiptIds].toSorted(),
        'Every actual certificate receipt must have exactly one durable audit effect',
    )
}

/** Name every selected fault explicitly; selection remains separate from completed execution evidence. */
export function backgroundFaultSelection(extendedRecovery: boolean): string[] {
    return [
        'notification-lease-faults',
        'web-stop',
        'controller-stop',
        'postgres-pause',
        'web-pause',
        ...(extendedRecovery
            ? ['interrupted-certificate-jobs', 'active-work-restore', 'audit-cursor-replay']
            : []),
    ]
}

export const backgroundSlo = {
    managementReadP99Ms: 500,
    ssrP99Ms: 1000,
    proxyP99Ms: 1000,
    proxyFailures: 0,
    recoveryMs: 150000,
    extendedRecoveryMs: 600000,
    minimumContinuousSamples: 8,
    minimumContinuousSpanMs: 30000,
    notifications: {
        attempted: 320,
        acknowledged: 280,
        permanentFailures: 40,
        schedulerDrainMs: 700000,
        wallBudgetMs: 45000,
    },
    discovery: { events: 256, inventory: 8, reconnects: 3, recoveryMs: 45000 },
} as const

/** Accept bounded recovery-worker options and cap the observation window at five minutes. */
export function parseBackgroundOptions(args: string[]): BackgroundOptions {
    const flags = new Map<string, string>()
    for (let index = 0; index < args.length; index += 2) {
        const flag = args[index]!
        const value = args[index + 1]
        if (
            ![
                '--seed',
                '--duration-seconds',
                '--image',
                '--report',
                '--extended-recovery',
                '--contention',
            ].includes(flag) ||
            flags.has(flag) ||
            !value ||
            value.startsWith('--')
        )
            throw new Error('Invalid background option')
        flags.set(flag, value)
    }
    const extendedRecovery = flags.get('--extended-recovery') ?? 'false'
    const contention = flags.get('--contention') ?? 'false'
    if (!['true', 'false'].includes(extendedRecovery) || !['true', 'false'].includes(contention))
        throw new Error('Background workload outside fixed bounds')
    const inherited = parseReliabilityOptions(
        [...flags]
            .filter(([flag]) =>
                ['--seed', '--duration-seconds', '--image', '--report'].includes(flag),
            )
            .flat(),
    )
    if (inherited.durationSeconds > 300)
        throw new Error(
            'Background scenarios are bounded to five minutes; use release reliability for soaks',
        )
    return {
        seed: inherited.seed,
        durationSeconds: inherited.durationSeconds,
        ...(inherited.image ? { image: inherited.image } : {}),
        ...(inherited.reportPath ? { reportPath: inherited.reportPath } : {}),
        ...(extendedRecovery === 'true' ? { extendedRecovery: true as const } : {}),
        ...(contention === 'true' ? { contention: true as const } : {}),
    }
}

/** Compute nearest-rank tails without mutating input; reject invalid samples and represent missing evidence with null percentiles. */
export function backgroundDistribution(values: readonly number[]) {
    if (values.some((value) => !Number.isFinite(value) || value < 0))
        throw new Error('Invalid background measurement')
    const sorted = values.toSorted((a, b) => a - b)
    const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1] ?? null
    return {
        count: sorted.length,
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        max: sorted.at(-1) ?? null,
    }
}

/** Require monotonic continuous samples within one process generation for trends; recovery samples cannot repair missing continuous evidence. */
export function backgroundResourceEvidence(samples: BackgroundResourceSample[]) {
    const numeric = [
        'elapsedSeconds',
        'memoryBytes',
        'cpuPercent',
        'pids',
        'postgresConnections',
        'webFds',
        'controllerFds',
        'caddyFds',
        'restartCount',
    ] as const
    const valid = samples.filter(
        (item) =>
            item.sample.phase === item.kind &&
            numeric.every((key) => Number.isFinite(item.sample[key]) && item.sample[key] >= 0),
    )
    const groups = Map.groupBy(
        valid.filter((item) => item.kind === 'continuous' && !item.warmup),
        (item) => item.generation,
    )
    const comparable = [...groups.values()].some(
        (group) =>
            group.length >= backgroundSlo.minimumContinuousSamples &&
            group.every(
                (item, index) =>
                    index === 0 ||
                    item.sample.elapsedSeconds > group[index - 1]!.sample.elapsedSeconds,
            ) &&
            (group.at(-1)!.sample.elapsedSeconds - group[0]!.sample.elapsedSeconds) * 1000 >=
                backgroundSlo.minimumContinuousSpanMs,
    )
    const values = valid.map((item) => item.sample)
    const maxima = Object.fromEntries(
        [
            'memoryBytes',
            'cpuPercent',
            'pids',
            'postgresConnections',
            'webFds',
            'controllerFds',
            'caddyFds',
        ].map((key) => [
            key,
            values.length
                ? Math.max(...values.map((value) => value[key as keyof typeof value] as number))
                : null,
        ]),
    )
    const processMemory = memoryResourceEvidence(samples.map((item) => item.sample))
    const violated = values.some(
        (value) =>
            value.memoryBytes > resourceLimits.memoryBytes ||
            value.pids > resourceLimits.pids ||
            value.postgresConnections > resourceLimits.postgresConnections ||
            value.oomKilled,
    )
    return {
        baseline: { name: 'appliance-1g-2cpu-512pid-100conn', ...resourceLimits, cpuCores: 2 },
        continuous: samples.filter((item) => item.kind === 'continuous').length,
        recovered: samples.filter((item) => item.kind === 'recovered').length,
        processGenerations: groups.size,
        missingTelemetry: samples.length - valid.length,
        trendEvidence: comparable ? 'comparable' : 'insufficient',
        status: violated
            ? 'unmet'
            : valid.length !== samples.length || !values.length
              ? 'insufficient'
              : 'met',
        maxima: { ...maxima, ...processMemory.maxima },
        processMemoryComplete: processMemory.complete,
        memoryMeasurementSemantics: processMemory.semantics,
        stabilityClaimed: false,
    }
}
