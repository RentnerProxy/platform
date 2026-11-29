import { createContext } from 'react'

import type { AppDialogSurface } from './Types/app-dialog-surface.types.ts'

/**
 * A platform dialog an app is drawn in, such as a host row action. A remotely drawn app whose root
 * is a `ui-dialog` fills its title, navigation and footer instead of opening a second dialog.
 */
export const AppDialogSurfaceContext = createContext<AppDialogSurface | undefined>(undefined)
