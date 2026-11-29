import { useMemo } from 'react'
import type { z } from 'zod'

import type { RemoteUiElementEntry } from '@/lib/AppUi/remote-tree.ts'

/**
 * The typed properties of one element. The tree accepted them against the same catalog schema, so
 * parsing only names their type; it runs again only when the entry's properties change.
 */
export default function useRemoteProperties<Schema extends z.ZodType>(
    schema: Schema,
    entry: RemoteUiElementEntry,
): z.output<Schema> {
    return useMemo(() => schema.parse(entry.properties), [schema, entry.properties])
}
