import useAsyncAction from '@/shared/Feedback/Hooks/useAsyncAction.ts'
import { useForm, useStore } from '@tanstack/react-form'
import { useId, useRef, useState, type FormEvent } from 'react'
import { toast } from '@rentnerkev/toasts'
import { dockerEndpointSchema } from '@/lib/DockerDiscovery/validation.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type {
    DiscoveryConnectionProps,
    DiscoveryConnectionLogicResult,
} from '../../../Types/discovery-ui.types.ts'

export default function useDiscoveryConnectionLogic(props: DiscoveryConnectionProps) {
    const runAction = useAsyncAction()
    const { t } = useTranslationStore()
    const formId = useId()
    const testing = useRef(false)
    const [isTesting, setIsTesting] = useState(false)
    const [testedEndpoint, setTestedEndpoint] = useState<string | null>(null)
    const { context } = props
    const form = useForm({
        defaultValues: { endpoint: context?.endpoint ?? '', acknowledgeRestore: false },
        onSubmit: async ({ value }) => {
            const endpoint = value.endpoint.trim()
            if (
                props.pending ||
                testing.current ||
                props.runtime.locked ||
                !props.runtime.canConfigure ||
                !context
            )
                return
            if (!dockerEndpointSchema.safeParse(endpoint).success) {
                toast.error(t('admin.dockerDiscovery.errors.invalid_input'), {
                    title: t('toast.titles.error'),
                })
                return
            }
            if (
                testedEndpoint !== endpoint ||
                (context.restorePaused && !value.acknowledgeRestore)
            ) {
                toast.info(t('admin.dockerDiscovery.messages.testRequired'), {
                    title: t('toast.titles.info'),
                })
                return
            }
            await props.onSave({
                ...value,
                endpoint,
                connectorRevision: context.connectorRevision,
            })
        },
    })
    const values = useStore(form.store, (state) => state.values)
    async function test() {
        if (testing.current || props.pending || props.runtime.locked || !props.runtime.canConfigure)
            return
        const endpoint = values.endpoint.trim()
        if (!dockerEndpointSchema.safeParse(endpoint).success) {
            toast.error(t('admin.dockerDiscovery.errors.invalid_input'), {
                title: t('toast.titles.error'),
            })
            return
        }
        testing.current = true
        setIsTesting(true)
        setTestedEndpoint(null)
        try {
            const result = await props.api.inspect({ endpoint })
            setTestedEndpoint(endpoint)
            toast.success(
                t('admin.dockerDiscovery.messages.tested', { count: result.candidates.length }),
                { title: t('toast.titles.success') },
            )
        } catch (error) {
            const key = error instanceof Error ? error.message : ''
            toast.error(
                t(
                    /^(admin\.dockerDiscovery\.errors\.[a-zA-Z_]+|errors\.[a-zA-Z_]+)$/u.test(key)
                        ? key
                        : 'admin.dockerDiscovery.errors.requestFailed',
                ),
                { title: t('toast.titles.error') },
            )
        } finally {
            testing.current = false
            setIsTesting(false)
        }
    }
    return {
        form,
        state: {
            formId,
            pending: props.pending || isTesting,
            testing: isTesting,
            canSave:
                props.runtime.canConfigure &&
                !props.runtime.locked &&
                testedEndpoint === values.endpoint.trim() &&
                (!context?.restorePaused || values.acknowledgeRestore),
            canEnableSynchronization:
                !props.pending &&
                !isTesting &&
                !props.runtime.locked &&
                props.runtime.canEnable &&
                values.endpoint.trim() === props.runtime.endpoint,
        },
        handler: {
            test,
            close: () => {
                if (!props.pending && !testing.current) props.onClose()
            },
            disconnect: () => {
                if (
                    !props.pending &&
                    !testing.current &&
                    !props.runtime.locked &&
                    props.runtime.canDisconnect
                )
                    runAction(() => props.onDisconnect())
            },
            enable: () => {
                if (
                    !props.pending &&
                    !testing.current &&
                    !props.runtime.locked &&
                    props.runtime.canEnable &&
                    values.endpoint.trim() === props.runtime.endpoint
                )
                    props.onEnable()
            },
            disable: () => {
                if (
                    !props.pending &&
                    !testing.current &&
                    !props.runtime.locked &&
                    props.runtime.canDisable
                )
                    props.onDisable()
            },
            retry: () => {
                if (
                    !props.pending &&
                    !testing.current &&
                    !props.runtime.locked &&
                    props.runtime.showRetry &&
                    props.runtime.canRetry
                )
                    props.onRetry()
            },
            submit: (event: FormEvent<HTMLFormElement>) => {
                event.preventDefault()
                runAction(() => form.handleSubmit())
            },
        },
    } satisfies DiscoveryConnectionLogicResult<typeof form>
}
