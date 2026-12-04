import type { ProxyHostSummary } from '@/lib/Admin/ProxyHostManagement/Types/proxy-hosts.types.ts'

export interface ProxyHostTableActionInputs {
    readonly canDelete: boolean
    readonly canDisable: boolean
    readonly canRequestCertificate?: boolean
    readonly canEnable: boolean
    readonly canUpdate: boolean
    readonly canDuplicate?: (host: ProxyHostSummary) => boolean
    readonly isPending: boolean
    readonly host: ProxyHostSummary
    readonly onDelete: (value: ProxyHostSummary) => void
    readonly onDisable: (value: ProxyHostSummary) => void
    readonly onDomainCheck?: (value: ProxyHostSummary) => void
    readonly onMonitoring?: (value: ProxyHostSummary) => void
    readonly onEdit: (value: ProxyHostSummary) => void
    readonly onDuplicate?: (value: ProxyHostSummary) => void
    readonly onEnable: (value: ProxyHostSummary) => void
    readonly onConfig?: (value: ProxyHostSummary) => void
    readonly onRequestCertificate?: (value: ProxyHostSummary) => void
    /** Row actions installed apps add for this host, already limited to apps covering it. */
    readonly appActions?: readonly ProxyHostAppActionItem[]
}

export interface ProxyHostAppActionItem {
    readonly key: string
    readonly label: string
    readonly onSelect: () => void
    readonly onIntent?: (() => void) | undefined
}
