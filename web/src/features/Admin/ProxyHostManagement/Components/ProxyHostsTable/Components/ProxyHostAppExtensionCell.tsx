import { useContext } from 'react'

import AppHostTableCell from '@/features/AppUi/Components/AppHostTableCell.tsx'
import AppViewErrorBoundary from '@/features/AppUi/Components/AppViewErrorBoundary.tsx'
import { AppHostTableContext } from '@/features/AppUi/appHostTableContext.ts'
import usePrewarmAppHostAction from '@/features/AppUi/Hooks/usePrewarmAppHostAction.ts'
import type { AppHostTableColumn } from '@/features/AppUi/Types/app-host-table.types.ts'
import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'

interface ProxyHostAppExtensionCellProps {
    readonly host: ProxyHostSummary
    readonly column: AppHostTableColumn
}

/** One host's cell in an app column; it opens the column's row action when the host offers it. */
export default function ProxyHostAppExtensionCell(props: ProxyHostAppExtensionCellProps) {
    return (
        <AppViewErrorBoundary compact>
            <ProxyHostAppExtensionCellContent {...props} />
        </AppViewErrorBoundary>
    )
}

function ProxyHostAppExtensionCellContent({ host, column }: ProxyHostAppExtensionCellProps) {
    const table = useContext(AppHostTableContext)
    const prewarm = usePrewarmAppHostAction()
    const onAction = table?.onAction
    const action = table?.view
        .actionsFor(host.id)
        .find((candidate) => candidate.key === column.actionKey)
    return (
        <AppHostTableCell
            view={table?.view.cell(column, host.id) ?? { state: 'loading' }}
            hostName={host.domains[0] ?? host.forwardHost}
            onOpen={action && onAction ? () => onAction(host, action) : undefined}
            onIntent={action && onAction ? () => prewarm(host.id, action) : undefined}
        />
    )
}
