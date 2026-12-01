import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import useCatalogCrashLogLogic from '../Hooks/useCatalogCrashLogLogic.ts'

export default function CatalogCrashLog({ installationId }: { installationId: string }) {
    const { t } = useTranslationStore()
    const { state, handler } = useCatalogCrashLogLogic(installationId)
    const { result } = state

    return (
        <details className="basis-full" onToggle={handler.handleToggle}>
            <summary className="w-fit cursor-pointer text-sm font-semibold text-ink">
                {t('appCatalog.management.crashLog.title')}
            </summary>
            {state.isOpen ? (
                <div className="mt-2 min-w-0 space-y-2 text-sm text-muted">
                    <p aria-live="polite">
                        {result === undefined
                            ? t('appCatalog.management.crashLog.loading')
                            : result === null
                              ? t('appCatalog.management.crashLog.empty')
                              : typeof result === 'string'
                                ? t('appCatalog.management.crashLog.unavailable')
                                : t('appCatalog.management.crashLog.generation', {
                                      generation: result.generation,
                                  })}
                    </p>
                    {result && typeof result !== 'string' ? (
                        result.stderr ? (
                            <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-surface-raised p-3 wrap-anywhere whitespace-pre-wrap text-ink">
                                {result.stderr}
                            </pre>
                        ) : (
                            <p>{t('appCatalog.management.crashLog.noStderr')}</p>
                        )
                    ) : null}
                </div>
            ) : null}
        </details>
    )
}
