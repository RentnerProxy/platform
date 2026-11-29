import { createContext } from 'react'

import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'
import type { AppHostTableAction, AppHostTableView } from './Types/app-host-table.types.ts'

/**
 * The app cells and row actions of the visible hosts. Cells read it, so a refresh updates them
 * without rebuilding the table's columns.
 */
export const AppHostTableContext = createContext<
    | {
          readonly view: AppHostTableView
          readonly onAction?:
              ((host: ProxyHostSummary, action: AppHostTableAction) => void) | undefined
      }
    | undefined
>(undefined)
