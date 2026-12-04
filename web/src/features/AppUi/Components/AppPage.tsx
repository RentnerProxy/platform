import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { AppPageHeadingContext } from '../appPageHeadingContext.ts'

export default function AppPage({ title, children }: { title: string; children: ReactNode }) {
    const [headings, setHeadings] = useState<readonly string[]>([])
    const register = useCallback((id: string) => {
        setHeadings((previous) => [...previous, id])
        return () => setHeadings((previous) => previous.filter((heading) => heading !== id))
    }, [])
    const [primary] = headings
    const context = useMemo(() => ({ primary, register }), [primary, register])

    return (
        <AppPageHeadingContext value={context}>
            <section>
                {primary === undefined ? (
                    <h1 className="mb-6 font-display text-4xl text-ink">{title}</h1>
                ) : null}
                {children}
            </section>
        </AppPageHeadingContext>
    )
}
