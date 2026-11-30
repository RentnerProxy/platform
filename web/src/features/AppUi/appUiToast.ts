import { toast } from '@rentnerkev/toasts'

import type { AppUiToast } from '@/lib/AppUi/bridge.ts'

/** A toast an app asked for, always titled with the app's name so it never looks like the platform's. */
export function showAppToast(appName: string, { tone, heading, text }: AppUiToast) {
    toast[tone](text, { title: heading ? `${appName} · ${heading}` : appName })
}
