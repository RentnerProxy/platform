import type { AppUiHostCellTone } from '@/lib/AppUi/contract.ts'

/** An app column as the host table shows it. */
export interface AppHostTableColumn {
    readonly key: string
    readonly installationId: string
    readonly columnId: string
    readonly header: string
    /** The row action a cell opens, when the app declares one the user may use. */
    readonly actionKey?: string
}

/** An app row action as the host menu offers it. */
export interface AppHostTableAction {
    readonly key: string
    readonly installationId: string
    readonly actionId: string
    readonly label: string
    readonly route: string
}

/** One app cell, localized and formatted for the user. */
export type AppHostCellView =
    | { readonly state: 'loading' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'noData' }
    | {
          readonly state: 'value'
          readonly status?: { readonly tone: AppUiHostCellTone; readonly label: string }
          readonly text?: string
          readonly time?: { readonly value: string; readonly label: string }
          readonly measure?: string
      }

export interface AppHostTableView {
    readonly ownerNames: ReadonlyMap<string, string>
    readonly columns: readonly AppHostTableColumn[]
    readonly actions: readonly AppHostTableAction[]
    readonly cell: (column: AppHostTableColumn, hostId: string) => AppHostCellView
    /** The row actions offered for a host: only apps whose grants cover it. */
    readonly actionsFor: (hostId: string) => readonly AppHostTableAction[]
}

export interface AppHostTableCellProps {
    readonly view: AppHostCellView
    readonly hostName: string
    readonly onOpen?: (() => void) | undefined
    /** The user is about to open the cell's action. */
    readonly onIntent?: (() => void) | undefined
}

export interface AppHostActionDialogProps {
    readonly open: boolean
    readonly installationId: string
    readonly actionId: string
    readonly hostId: string
    readonly hostDomains: readonly string[]
    readonly onOpenChange: (open: boolean) => void
}
