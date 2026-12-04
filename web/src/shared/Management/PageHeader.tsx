import type { PageHeaderProps } from './Types/management-component-props.types.ts'

export default function PageHeader({
    action,
    description,
    eyebrow,
    headingLevel = 1,
    title,
}: PageHeaderProps) {
    const Heading = headingLevel === 1 ? 'h1' : 'h2'
    return (
        <header className="mb-8 flex flex-wrap items-end justify-between gap-6">
            <div>
                {eyebrow ? (
                    <p className="m-0 font-mono text-[0.68rem] font-bold tracking-[0.16em] text-accent-ring uppercase">
                        {eyebrow}
                    </p>
                ) : null}
                {title !== undefined ? (
                    <Heading className="mt-[0.55rem] font-display text-[clamp(2rem,5vw,3.4rem)] leading-none tracking-[-0.045em] text-ink">
                        {title}
                    </Heading>
                ) : null}
                {description ? (
                    <p className="mt-[0.9rem] max-w-2xl leading-[1.65] text-muted">{description}</p>
                ) : null}
            </div>
            {action ? <div className="flex flex-wrap gap-3">{action}</div> : null}
        </header>
    )
}
