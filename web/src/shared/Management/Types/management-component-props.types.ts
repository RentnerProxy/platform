import type { ReactNode } from 'react'

export interface PageHeaderProps {
    readonly action?: ReactNode
    readonly description?: string | undefined
    readonly eyebrow?: string | undefined
    readonly title: string
}

export interface ContentStateProps {
    readonly action?: ReactNode
    readonly busy?: boolean
    readonly description?: string | undefined
    readonly title: string
}
