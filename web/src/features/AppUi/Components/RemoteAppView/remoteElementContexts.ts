import { createContext } from 'react'

import type {
    RemoteDialogContextValue,
    RemoteTabsContextValue,
} from './Types/remote-app-view.types.ts'

/** The nearest app dialog; elements outside one see undefined. */
export const RemoteDialogContext = createContext<RemoteDialogContextValue | undefined>(undefined)

/** The ID of the nearest app form, which its fields write their values into. */
export const RemoteFormContext = createContext<string | undefined>(undefined)

/** The selected tab of the nearest app tabs, which their panels show or hide by. */
export const RemoteTabsContext = createContext<RemoteTabsContextValue | undefined>(undefined)

/** The root dialog that becomes the platform dialog the app was opened in. */
export const RemoteEmbeddedDialogContext = createContext<string | undefined>(undefined)
