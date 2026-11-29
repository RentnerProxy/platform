import { createContext } from 'react'

import type { RemoteAppViewContextValue } from './Types/remote-app-view.types.ts'

/** The tree and event sink of one remotely rendered app; every drawn node reads it. */
export const RemoteAppViewContext = createContext<RemoteAppViewContextValue | undefined>(undefined)
