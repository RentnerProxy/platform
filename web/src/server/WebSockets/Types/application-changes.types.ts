import type { ApplicationChangedEvent } from '@/lib/Live/Types/events.types.ts'
import type { LiveTopic } from '@/lib/Live/Types/realtime.types.ts'

export type ChangeListener = (topics: readonly LiveTopic[] | undefined) => void

export type ChangePublisher = (event: ApplicationChangedEvent) => Promise<unknown>
