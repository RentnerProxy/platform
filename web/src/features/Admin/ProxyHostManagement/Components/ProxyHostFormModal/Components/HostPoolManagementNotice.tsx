import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type useHostPoolReturn from '../Hooks/useHostPoolReturn.ts'

export default function HostPoolManagementNotice({
    controller,
    disabled,
    confirm,
}: {
    readonly controller: ReturnType<typeof useHostPoolReturn>
    readonly disabled: boolean
    readonly confirm: () => void
}) {
    const { t } = useTranslationStore()
    const {
        state: { proof, pending, error, returned },
        handler,
    } = controller
    if (returned) return <output>{t('admin.proxyHosts.upstreamPool.returned')}</output>
    return (
        <div className="grid gap-3 rounded-lg border border-border p-3 text-sm" aria-busy={pending}>
            <p>
                {proof
                    ? t('admin.proxyHosts.upstreamPool.returnNotice', {
                          domains: proof.domains.join(', '),
                      })
                    : t('admin.proxyHosts.upstreamPool.managedNotice')}
            </p>
            {error ? <p role="alert">{t(error)}</p> : null}
            <div className="flex flex-wrap gap-2">
                {proof ? (
                    <>
                        <button
                            type="button"
                            className={buttonClassName('secondary')}
                            disabled={pending || disabled}
                            onClick={handler.cancel}
                        >
                            {t('common.cancel')}
                        </button>
                        <button
                            type="button"
                            className={buttonClassName('primary')}
                            disabled={pending || disabled}
                            onClick={confirm}
                        >
                            {t('admin.proxyHosts.upstreamPool.returnConfirm')}
                        </button>
                    </>
                ) : (
                    <button
                        type="button"
                        className={buttonClassName('secondary')}
                        disabled={pending || disabled}
                        onClick={handler.preview}
                    >
                        {t('admin.proxyHosts.upstreamPool.returnAction')}
                    </button>
                )}
            </div>
        </div>
    )
}
