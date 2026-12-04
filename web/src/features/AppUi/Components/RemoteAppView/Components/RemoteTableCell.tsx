import HttpStatusBadge from '@/shared/HttpStatusBadge/index.tsx'
import { appUiBadgeClassName, appUiTones } from '../../../appUiPresentation.ts'
import type { RemoteTableCellProps } from '../Types/remote-app-view.types.ts'
import RemoteUiIcon from './RemoteUiIcon.tsx'

function TimeCell({
    value,
    label,
}: {
    readonly value: string
    readonly label: string | undefined
}) {
    if (label === undefined) return <span className="break-words">{value}</span>
    return (
        <time dateTime={value} className="whitespace-nowrap">
            {label}
        </time>
    )
}

/** One table cell an app sends, drawn by its shape; the column kind decides for plain values. */
export default function RemoteTableCell({ kind, cell, formats }: RemoteTableCellProps) {
    if (cell === undefined || cell === null) return <span className="text-muted">—</span>
    if (typeof cell === 'number') {
        if (kind === 'http-status') return <HttpStatusBadge status={cell} />
        return <span className="font-mono whitespace-nowrap">{formats.number.format(cell)}</span>
    }
    if (typeof cell === 'string') {
        if (kind === 'time') return <TimeCell value={cell} label={formats.time(cell)} />
        return (
            <span className={kind === 'mono' ? 'font-mono break-all' : 'break-words'}>{cell}</span>
        )
    }
    if ('badge' in cell) {
        const tone = appUiTones[cell.badge.tone]
        return (
            <span className={`${appUiBadgeClassName} ${tone.className}`}>
                {cell.badge.icon ? (
                    <RemoteUiIcon icon={cell.badge.icon} className="size-3.5" />
                ) : (
                    <tone.Icon aria-hidden="true" className="size-3.5" />
                )}
                {cell.badge.label}
            </span>
        )
    }
    if ('time' in cell) return <TimeCell value={cell.time} label={formats.time(cell.time)} />
    if ('measure' in cell)
        return (
            <span className="font-mono whitespace-nowrap">
                {formats.measure(cell.measure.value, cell.measure.unit)}
            </span>
        )
    return <HttpStatusBadge status={cell.httpStatus} />
}
