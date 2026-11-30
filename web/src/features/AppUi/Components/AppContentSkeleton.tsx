const pulse = 'block animate-pulse rounded-full bg-neutral motion-reduce:animate-none'

/**
 * What an app shows while it starts or loads its data: the shape of a page of facts, a chart and
 * a list instead of a line of text. The platform's own wait, the app's handshake and the UI kit's
 * loading state all draw it, so the steps of an opening app look like one calm state.
 */
export default function AppContentSkeleton({ label }: { readonly label: string }) {
    return (
        <output aria-live="polite" aria-busy="true" className="grid min-w-0 gap-6 py-1">
            <span className="sr-only">{label}</span>
            <div aria-hidden="true" className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
                {['w-40', 'w-32', 'w-44', 'w-28'].map((width) => (
                    <div key={width} className="grid gap-2">
                        <span className={`${pulse} h-3 w-20`} />
                        <span className={`${pulse} h-4 ${width} max-w-full`} />
                    </div>
                ))}
            </div>
            <div
                aria-hidden="true"
                className="h-40 animate-pulse rounded-2xl bg-neutral motion-reduce:animate-none"
            />
            <div aria-hidden="true" className="grid gap-3">
                {['w-full', 'w-11/12', 'w-4/5'].map((width) => (
                    <span key={width} className={`${pulse} h-3.5 ${width}`} />
                ))}
            </div>
        </output>
    )
}
