import { uiKitCatalog } from '@rentnerproxy/app-contracts'
import { useContext, useId, useLayoutEffect } from 'react'

import PageHeader from '@/shared/Management/PageHeader.tsx'
import { AppPageHeadingContext } from '../../../appPageHeadingContext.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import { RemoteDialogContext } from '../remoteElementContexts.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'
import RemoteUiIcon from './RemoteUiIcon.tsx'

const gaps = { sm: 'gap-2', md: 'gap-4', lg: 'gap-6' } as const
const alignments = {
    start: 'items-start',
    center: 'items-center',
    end: 'items-end',
    stretch: 'items-stretch',
} as const
// Columns follow the width the app has, such as a dialog tab, rather than the window.
const gridColumns = {
    1: 'grid-cols-1',
    2: 'grid-cols-1 @xl:grid-cols-2',
    3: 'grid-cols-1 @xl:grid-cols-2 @3xl:grid-cols-3',
} as const

export function RemoteStack({ entry, children }: RemoteElementProps) {
    const { gap, direction, align, wrap } = useRemoteProperties(
        uiKitCatalog['ui-stack'].properties,
        entry,
    )
    return (
        <div
            className={`flex min-w-0 ${direction === 'horizontal' ? 'flex-row' : 'flex-col'} ${gaps[gap ?? 'md']} ${align ? alignments[align] : ''} ${wrap ? 'flex-wrap' : ''}`}
        >
            {children}
        </div>
    )
}

export function RemoteGrid({ entry, children }: RemoteElementProps) {
    const { columns, gap } = useRemoteProperties(uiKitCatalog['ui-grid'].properties, entry)
    return (
        <div className={`grid min-w-0 ${gridColumns[columns]} ${gaps[gap ?? 'md']}`}>
            {children}
        </div>
    )
}

export function RemoteCard({ entry, children }: RemoteElementProps) {
    const { heading, description, icon } = useRemoteProperties(
        uiKitCatalog['ui-card'].properties,
        entry,
    )
    return (
        <section className="grid min-w-0 gap-4 rounded-2xl border border-border bg-surface p-5">
            {heading || description ? (
                <header className="grid gap-1">
                    {heading ? (
                        <h2 className="m-0 flex items-center gap-2 text-base font-bold text-ink">
                            {icon ? (
                                <RemoteUiIcon icon={icon} className="size-4 text-accent-ring" />
                            ) : null}
                            {heading}
                        </h2>
                    ) : null}
                    {description ? (
                        <p className="m-0 text-sm leading-[1.55] text-muted">{description}</p>
                    ) : null}
                </header>
            ) : null}
            {children}
        </section>
    )
}

export function RemotePageHeader({ entry, slots }: RemoteElementProps) {
    const { eyebrow, heading, description } = useRemoteProperties(
        uiKitCatalog['ui-page-header'].properties,
        entry,
    )
    const page = useContext(AppPageHeadingContext)
    const dialog = useContext(RemoteDialogContext)
    const id = useId()
    const title = heading.trim() || undefined
    const register = !dialog && title ? page?.register : undefined
    // Replace the fallback before paint, and restore it when the visible header disappears.
    useLayoutEffect(() => register?.(id), [id, register])
    const primary = !dialog && (page === undefined || page?.primary === id)
    return (
        <PageHeader
            eyebrow={eyebrow}
            title={title}
            headingLevel={primary ? 1 : 2}
            description={description}
            action={slots.actions}
        />
    )
}

export function RemoteNav({ entry, emit }: RemoteElementProps) {
    const { label, value, items } = useRemoteProperties(uiKitCatalog['ui-nav'].properties, entry)
    return (
        <nav aria-label={label}>
            <ul className="m-0 flex list-none gap-1 overflow-x-auto p-0 py-1">
                {items.map((item) => (
                    <li key={item.route} className="shrink-0">
                        <button
                            type="button"
                            aria-current={item.route === value ? 'page' : undefined}
                            className={`min-h-10 cursor-pointer whitespace-nowrap rounded-lg border px-3 py-2 text-sm font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ring motion-reduce:transition-none ${item.route === value ? 'border-accent-border bg-accent-muted text-accent-ring' : 'border-transparent text-muted hover:border-border-strong hover:bg-surface-hover hover:text-ink'}`}
                            onClick={() => emit('navigate', { route: item.route })}
                        >
                            {item.label}
                        </button>
                    </li>
                ))}
            </ul>
        </nav>
    )
}
