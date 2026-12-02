import '@tanstack/react-start/server-only'
import { z } from 'zod'
import { controllerRequest } from './transport.server.ts'

const validation = z.strictObject({ allowed: z.boolean() })

export async function validateControllerAppUpstream(address: string): Promise<boolean | null> {
    const result = await controllerRequest('/internal/v1/proxy/app-upstream/validate', {
        method: 'POST',
        body: JSON.stringify({ address }),
        privileged: true,
        confidential: true,
        timeoutMs: 1_500,
        responseLimit: 256,
    })
    const parsed = validation.safeParse(result)
    return parsed.success ? parsed.data.allowed : null
}
