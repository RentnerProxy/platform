import type { z } from 'zod'
import type { backgroundSnapshotSchema } from '../background.validation.ts'
import type { ResourceSample } from '../../runtime-reliability/Types/control.types.ts'

export type BackgroundOptions = {
    seed: number
    durationSeconds: number
    image?: string
    reportPath?: string
    extendedRecovery?: true
    contention?: true
}

export type BackgroundSnapshot = z.output<typeof backgroundSnapshotSchema>
export type BackgroundResourceSample = {
    kind: 'continuous' | 'recovered'
    generation: string
    warmup: boolean
    sample: Omit<ResourceSample, 'phase'> & { phase: 'continuous' | 'recovered' }
}
