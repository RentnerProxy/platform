import { TextInput } from '@rentnerkev/inputs'
import { CustomSelect } from '@rentnerkev/select'

import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import type { AppUiDevPreviewSettingsProps } from '../Types/app-ui-dev-preview.types.ts'
import { APP_UI_DEV_BRIDGES } from '../validation.ts'

/** The installation the preview pretends to be; the settings take effect when applied. */
export default function AppUiDevPreviewSettings({
    draft,
    onDraftChange,
    onApply,
}: AppUiDevPreviewSettingsProps) {
    const { t } = useTranslationStore()

    return (
        <form
            className="grid content-start gap-4 rounded-2xl border border-border bg-surface p-5 shadow-surface"
            onSubmit={(event) => {
                event.preventDefault()
                onApply()
            }}
        >
            <h2 className="font-display text-xl text-ink">{t('appUi.devPreview.settings')}</h2>
            <CustomSelect
                name="surface"
                label={t('appUi.devPreview.surface')}
                value={draft.surface}
                options={[
                    { value: 'page', label: t('appUi.devPreview.surfacePage') },
                    { value: 'dialog', label: t('appUi.devPreview.surfaceDialog') },
                ]}
                onValueChange={(surface: string) =>
                    onDraftChange({ ...draft, surface: surface === 'dialog' ? 'dialog' : 'page' })
                }
            />
            <CustomSelect
                name="bridge"
                label={t('appUi.devPreview.bridge')}
                value={draft.bridge}
                options={APP_UI_DEV_BRIDGES.map((version) => ({ value: version, label: version }))}
                onValueChange={(bridge: string) =>
                    onDraftChange({
                        ...draft,
                        bridge: APP_UI_DEV_BRIDGES.find((version) => version === bridge) ?? '1.3.0',
                    })
                }
            />
            <TextInput
                name="name"
                label={t('appUi.devPreview.name')}
                value={draft.name}
                maxLength={80}
                autoComplete="off"
                onValueChange={(name) => onDraftChange({ ...draft, name })}
            />
            <TextInput
                name="routes"
                label={t('appUi.devPreview.routes')}
                description={t('appUi.devPreview.routesHint')}
                value={draft.routes}
                autoComplete="off"
                onValueChange={(routes) => onDraftChange({ ...draft, routes })}
            />
            <TextInput
                name="keys"
                label={t('appUi.devPreview.keys')}
                description={t('appUi.devPreview.keysHint')}
                value={draft.keys}
                autoComplete="off"
                onValueChange={(keys) => onDraftChange({ ...draft, keys })}
            />
            <TextInput
                name="dialogs"
                label={t('appUi.devPreview.dialogs')}
                description={t('appUi.devPreview.dialogsHint')}
                value={draft.dialogs}
                autoComplete="off"
                onValueChange={(dialogs) => onDraftChange({ ...draft, dialogs })}
            />
            {draft.surface === 'dialog' ? (
                <TextInput
                    name="host"
                    label={t('appUi.devPreview.host')}
                    description={t('appUi.devPreview.hostHint')}
                    value={draft.host ?? ''}
                    autoComplete="off"
                    onValueChange={(host) =>
                        onDraftChange({ ...draft, host: host.trim() || undefined })
                    }
                />
            ) : null}
            <button type="submit" className={buttonClassName('primary')}>
                {t('appUi.devPreview.apply')}
            </button>
        </form>
    )
}
