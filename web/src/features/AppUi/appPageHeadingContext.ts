import { createContext } from 'react'

interface AppPageHeading {
    readonly primary: string | undefined
    readonly register: (id: string) => () => void
}

/** Undefined outside an app page, null in a hidden region of an app page. */
export const AppPageHeadingContext = createContext<AppPageHeading | null | undefined>(undefined)
