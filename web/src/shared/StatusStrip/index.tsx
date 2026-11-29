import { CustomTooltip } from '@rentnerkev/tooltips/tooltip'

import type { StatusStripProps, StatusStripTone } from './Types/status-strip.types.ts'

const tones: Record<StatusStripTone, string> = {
    positive: 'bg-success-text',
    negative: 'bg-danger-text',
    warning: 'bg-warning-text',
    info: 'bg-info-text',
    neutral: 'bg-border-strong',
}

/** A row of status blocks, oldest first, each with its details in a tooltip. */
export default function StatusStrip({ label, gapLabel, slots }: StatusStripProps) {
    return (
        <ol aria-label={label} className="m-0 flex min-w-0 list-none gap-1 p-0">
            {slots.map((slot) => (
                <li key={slot.id} className="min-w-0 flex-1">
                    {'gap' in slot ? (
                        <span className="block h-7 rounded-sm border border-border bg-surface-hover">
                            <span className="sr-only">{gapLabel}</span>
                        </span>
                    ) : (
                        <CustomTooltip collisionPadding={12} content={slot.tooltip}>
                            <button
                                type="button"
                                aria-label={slot.label}
                                className={`block h-7 w-full cursor-default rounded-sm border-0 p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ring ${tones[slot.tone]}`}
                            />
                        </CustomTooltip>
                    )}
                </li>
            ))}
        </ol>
    )
}
