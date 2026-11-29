import useTabsLogic from './Hooks/useTabsLogic.ts'
import type { TabsProps } from './Types/tabs.types.ts'

const listClassNames = {
    bordered: 'flex gap-1 overflow-x-auto py-1',
    plain: 'flex gap-1 border-b border-border p-2',
}
const tabClassNames = {
    bordered: {
        base: 'min-h-10 flex-1 shrink-0 cursor-pointer whitespace-nowrap rounded-lg border px-3 py-2 text-sm font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
        active: 'border-accent-border bg-accent-muted text-accent-ring',
        inactive:
            'border-transparent text-muted hover:border-border-strong hover:bg-surface-hover hover:text-ink',
    },
    plain: {
        base: 'min-h-10 flex-1 rounded-lg px-3 py-2 text-sm font-bold focus-visible:outline-2 focus-visible:outline-accent-ring disabled:cursor-not-allowed disabled:opacity-50',
        active: 'bg-accent-muted text-accent-ring',
        inactive: 'text-muted hover:bg-surface-hover',
    },
}

/** An accessible tab list; the caller renders the panels with the matching IDs. */
export default function Tabs({
    idPrefix,
    label,
    items,
    value,
    onChange,
    disabled = false,
    variant = 'bordered',
    invalidLabel,
}: TabsProps) {
    const { handler } = useTabsLogic({ idPrefix, items, onChange })
    const styles = tabClassNames[variant]
    const anyInvalid = items.some((item) => item.invalid)

    return (
        <div role="tablist" aria-label={label} className={listClassNames[variant]}>
            {items.map((item, index) => (
                <button
                    key={item.id}
                    id={`${idPrefix}-tab-${item.id}`}
                    type="button"
                    role="tab"
                    aria-selected={item.id === value}
                    aria-controls={`${idPrefix}-panel-${item.id}`}
                    aria-describedby={
                        item.invalid && invalidLabel ? `${idPrefix}-tab-error` : undefined
                    }
                    data-invalid={item.invalid ?? false}
                    tabIndex={item.id === value ? 0 : -1}
                    disabled={disabled || item.disabled === true}
                    className={`${styles.base} ${item.id === value ? styles.active : styles.inactive}`}
                    onClick={() => onChange(item.id)}
                    onKeyDown={(event) => handler.handleKeyDown(event, index)}
                >
                    {item.label}
                    {item.invalid ? (
                        <span
                            aria-hidden="true"
                            className="ml-2 inline-flex size-4 items-center justify-center rounded-full bg-danger-bg text-xs font-extrabold text-danger-text"
                        >
                            !
                        </span>
                    ) : null}
                </button>
            ))}
            {anyInvalid && invalidLabel ? (
                <span id={`${idPrefix}-tab-error`} className="sr-only">
                    {invalidLabel}
                </span>
            ) : null}
        </div>
    )
}
