import { z } from 'zod'
import {
    MAX_PROXY_UPSTREAM_MEMBERS,
    PROXY_UPSTREAM_POLICIES,
} from '@/config/upstream-pools.config.ts'
import { proxyUpstreamMemberSchema } from '@/lib/ProxyRuntime/upstreamPool.ts'
import { appRecordId } from './identifiers.ts'

export const HOST_POOL_EDITOR = {
    appId: 'rentnerproxy.load-balancer',
    actionId: 'edit-upstream-pool',
    route: 'edit',
    permission: 'pool-edit',
} as const

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
export const hostPoolEditorBinding = z.strictObject({
    installationId: appRecordId,
    generation: z.number().int().positive().safe(),
    hostId: z.uuid().refine((id) => id === id.toLowerCase()),
})
export const hostPoolEditorPreview = hostPoolEditorBinding.extend({
    revision: digest,
    policy: z.enum(PROXY_UPSTREAM_POLICIES),
    members: z.array(proxyUpstreamMemberSchema).min(1).max(MAX_PROXY_UPSTREAM_MEMBERS),
})
export const hostPoolEditorSave = hostPoolEditorPreview.extend({
    confirmation: digest,
    takeOwnership: z.boolean(),
})
export const hostPoolReturnPreview = hostPoolEditorBinding.pick({ hostId: true })
export const hostPoolReturn = hostPoolReturnPreview.extend({ confirmation: digest })

export type HostPoolBinding = z.infer<typeof hostPoolEditorBinding>
export type HostPoolPreviewInput = z.infer<typeof hostPoolEditorPreview>
export type HostPoolSaveInput = z.infer<typeof hostPoolEditorSave>
export type HostPoolValues = Pick<HostPoolPreviewInput, 'policy' | 'members'>
export type HostPoolSnapshot = {
    revision: string
    pool: HostPoolValues | null
    primary: HostPoolValues['members'][number]
}
