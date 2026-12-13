import { z } from 'zod'
import {
    dockerDiscoveryCursorSchema,
    dockerDiscoverySnapshotSchema,
} from '@/lib/DockerDiscovery/validation.ts'

const name = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u)
const source = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('label'), value: name }),
    z.strictObject({ kind: z.literal('name'), value: name }),
    z.strictObject({ kind: z.literal('compose'), project: name, service: name }),
])
const reference = z.enum(['absent', 'valid', 'invalid'])
const candidate = dockerDiscoverySnapshotSchema.shape.candidates.element.shape

// Keep this independent of Docker's inspect format. No raw labels, rejected strings,
// security references or unselected network addresses cross the app boundary.
const fact = z.strictObject({
    containerId: candidate.containerId,
    source: source.nullable(),
    domains: candidate.domains.min(1).nullable(),
    scheme: z.enum(['http', 'https']).nullable(),
    port: z.enum(['valid', 'missing', 'ambiguous', 'invalid']),
    network: z.enum([
        'valid',
        'unsupported_mode',
        'invalid',
        'missing',
        'ambiguous',
        'missing_address',
    ]),
    target: candidate.target,
    running: z.boolean(),
    paused: z.boolean(),
    restarting: z.boolean(),
    unsupportedLabel: z.boolean(),
    unsupportedOrchestrator: z.boolean(),
    certificate: reference,
    accessPolicy: reference,
    tlsServerName: reference,
})

export const discoveryFactsSchema = z.strictObject({
    cursor: dockerDiscoveryCursorSchema,
    configuration: dockerDiscoverySnapshotSchema.shape.configuration,
    facts: z.array(fact).max(256),
})
