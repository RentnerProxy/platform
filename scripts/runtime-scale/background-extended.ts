import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
    prepareCertificateFixture,
    exerciseCertificates,
} from '../runtime-reliability/certificates.ts'
import { requestHttp3Client } from '../smoke/http3/client.ts'
import type { createHarness } from '../runtime-reliability/harness.ts'
import type { FixtureResult } from '../runtime-reliability/Types/harness.types.ts'

export type ExtendedRecoveryStage =
    | 'certificate-prepare'
    | 'certificate-exercise'
    | 'job-queue'
    | 'backup-restore'
    | 'job-resume'
    | 'job-applied'
    | 'runtime-sync'
    | 'certificate-metadata'
    | 'certificate-tls'
    | 'audit-replay'
    | 'budget'

/** Check cancellation between restore stages and verify the same queued certificate, exact activation, stale-write fences, and audit replay within ten minutes. */
export async function exerciseExtendedBackgroundRecovery(
    harness: Awaited<ReturnType<typeof createHarness>>,
    seed: number,
    paused: (operation: () => Promise<FixtureResult>) => Promise<FixtureResult>,
    checkCancellation: () => void = () => {},
    onStage: (stage: ExtendedRecoveryStage) => void = () => {},
) {
    checkCancellation()
    const context = harness.context
    const extra = { seed }
    const started = performance.now()
    checkCancellation()
    onStage('certificate-prepare')
    await prepareCertificateFixture(context)
    checkCancellation()
    onStage('certificate-exercise')
    await exerciseCertificates(context, 0)
    checkCancellation()
    onStage('job-queue')
    const queued = (await paused(() => context.fixture('background-job-prepare', extra)))
        .recovery as { jobId?: string; queuedForRestore?: boolean }
    assert.ok(queued.jobId && queued.queuedForRestore)
    checkCancellation()
    onStage('backup-restore')
    await harness.backupRestore()
    checkCancellation()
    onStage('job-resume')
    const resumed = (await context.fixture('background-job-resume', extra)).recovery as {
        jobId?: string
        leaseCleared?: boolean
    }
    assert.equal(resumed.jobId, queued.jobId)
    assert.equal(resumed.leaseCleared, true)
    let final: FixtureResult | undefined
    checkCancellation()
    onStage('job-applied')
    await context.waitFor(
        async () => {
            checkCancellation()
            final = await context.fixture('jobs-read')
            assert.equal(final.currentJob?.id, queued.jobId)
            return final.currentJob?.stage === 'applied'
        },
        'Restored active certificate job reaches its durable applied fence',
        150000,
    )
    assert.ok(final?.currentJob?.certificateId)
    checkCancellation()
    onStage('runtime-sync')
    await context.synced(await context.fixture('snapshot'))
    checkCancellation()
    onStage('certificate-metadata')
    const metadata = await context.controller(
        '/internal/v1/certificates/' + final.currentJob.certificateId,
    )
    assert.equal(metadata.status, 200)
    assert.equal(typeof metadata.body.fingerprint, 'string')
    checkCancellation()
    onStage('certificate-tls')
    const tls = await requestHttp3Client(context.command, {
        image: context.http3Image,
        caFile: join(context.temp, 'reliability-issuance-ca.pem'),
        hostname: context.domain,
        port: context.tlsPort,
        address: context.container,
        network: context.network,
        protocol: '--http1.1',
    })
    assert.equal(tls.status, 200)
    assert.equal(
        tls.fingerprint,
        metadata.body.fingerprint,
        'Restored job activates its exact durable certificate',
    )
    checkCancellation()
    onStage('audit-replay')
    const audit = (await paused(() => context.fixture('background-audit-replay', extra))).recovery
    checkCancellation()
    onStage('budget')
    const elapsedMs = performance.now() - started
    assert.ok(
        elapsedMs <= 600000,
        'Extended recovery exceeds its predeclared ten-minute fault budget',
    )
    return {
        status: 'met',
        elapsedMs,
        interruptedCertificateJobs: true,
        activeRestore: {
            jobId: queued.jobId,
            finalStage: 'applied',
        },
        audit,
    }
}
