import { runFixture } from '../runtime-reliability/fixture-core.ts'
import type { FixtureContext } from '../runtime-reliability/Types/fixture.types.ts'
import { executeFixture } from '../runtime-reliability/fixture.ts'
import { backgroundSnapshotSchema } from './background.validation.ts'
import { backgroundRecoveryFixture } from './background-recovery.ts'
import { backgroundContentionFixture } from './background-contention-fixture.ts'
import { runBackgroundDiscovery } from './background-discovery.ts'
import { runBackgroundNotifications } from './background-notifications.ts'

/** Record an authenticated host-list read without depending on the retired monitoring scheduler. */
async function snapshot(context: FixtureContext) {
    const started = performance.now()
    await context.authorized(context.hosts.getProxyHostsService)
    return backgroundSnapshotSchema.parse({
        origin: Date.now(),
        managementReadMs: performance.now() - started,
    })
}

/** Dispatch remaining notification, discovery, and recovery worker fixtures. */
async function execute(context: FixtureContext): Promise<Record<string, unknown>> {
    if (!context.command.phase.startsWith('background-')) return executeFixture(context)
    if (context.command.phase.startsWith('background-contention-')) {
        const detail = await backgroundContentionFixture(context)
        return {
            contention: detail,
            desiredRevision: (await context.runtime.getProxyRuntimeSnapshotService()).revision,
        }
    }
    if (context.command.phase === 'background-read' && context.command.contention) {
        const [background, contention] = await Promise.all([
            snapshot(context),
            backgroundContentionFixture({
                ...context,
                command: { ...context.command, phase: 'background-contention-read' },
            }),
        ])
        return {
            background,
            contention,
            desiredRevision: (await context.runtime.getProxyRuntimeSnapshotService()).revision,
        }
    }
    const detail = [
        'background-job-prepare',
        'background-job-resume',
        'background-audit-replay',
    ].includes(context.command.phase)
        ? { recovery: await backgroundRecoveryFixture(context) }
        : context.command.phase === 'background-discovery'
          ? { discovery: await runBackgroundDiscovery(context.command.seed) }
          : context.command.phase === 'background-notifications'
            ? { notifications: await runBackgroundNotifications(context) }
            : { background: await snapshot(context) }
    const desired = await context.runtime.getProxyRuntimeSnapshotService()
    return { ...detail, desiredRevision: desired.revision }
}

if (import.meta.main) await runFixture(execute)
