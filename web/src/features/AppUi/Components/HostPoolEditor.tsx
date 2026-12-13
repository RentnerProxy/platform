import { TextInput } from '@rentnerkev/inputs'
import { CustomSelect } from '@rentnerkev/select/select'
import { useId } from 'react'
import { PROXY_UPSTREAM_POLICIES } from '@/config/upstream-pools.config.ts'
import type { HostPoolBinding, HostPoolSnapshot } from '@/lib/AppUi/host-pool-editor.ts'
import { buttonClassName } from '@/shared/Buttons/buttonStyles.ts'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { useAppUi } from '../AppUiProvider.tsx'
import useHostPoolEditorLogic, { useLoadHostPoolEditor } from '../Hooks/useHostPoolEditorLogic.ts'

export default function HostPoolEditor({
    binding,
    onSaved,
}: {
    readonly binding: HostPoolBinding
    readonly onSaved: () => void
}) {
    const { t } = useTranslationStore()
    const sessionId = useAppUi()?.sessionId ?? undefined
    const load = useLoadHostPoolEditor(binding, sessionId)
    if (load.isPending) return <output>{t('common.loading')}</output>
    if (!load.data)
        return (
            <div className="grid gap-3">
                <output role="alert">{t('appUi.unavailable')}</output>
                <button
                    type="button"
                    className={buttonClassName('secondary')}
                    disabled={load.isFetching}
                    onClick={() => void load.refetch()}
                >
                    {t('common.retry')}
                </button>
            </div>
        )
    return (
        <PoolEditorForm
            key={JSON.stringify([
                sessionId,
                binding.installationId,
                binding.generation,
                binding.hostId,
            ])}
            binding={binding}
            snapshot={load.data}
            load={load}
            onSaved={onSaved}
        />
    )
}

function PoolEditorForm({
    binding,
    snapshot,
    load,
    onSaved,
}: {
    readonly binding: HostPoolBinding
    readonly snapshot: HostPoolSnapshot
    readonly load: ReturnType<typeof useLoadHostPoolEditor>
    readonly onSaved: () => void
}) {
    const { t } = useTranslationStore()
    const formId = useId()
    const {
        state: { draft, reviewed, busy, error, needsReload, current },
        handler,
        maxMembers,
    } = useHostPoolEditorLogic(binding, snapshot, load, onSaved)
    return (
        <div className="grid gap-4" aria-busy={busy}>
            {error ? <p role="alert">{t(error)}</p> : null}
            {needsReload ? (
                <button
                    type="button"
                    className={buttonClassName('secondary')}
                    disabled={busy}
                    onClick={() => void handler.reloadCurrent()}
                >
                    {t('admin.proxyHosts.upstreamPool.reloadCurrent')}
                </button>
            ) : null}
            {current ? (
                <section aria-labelledby={formId + '-current'}>
                    <h3 id={formId + '-current'} className="text-sm font-bold">
                        {t('admin.proxyHosts.upstreamPool.currentPool')}
                    </h3>
                    <p>{t(`admin.proxyHosts.upstreamPool.${current.pool?.policy ?? 'single'}`)}</p>
                    <PoolMembers members={current.pool?.members ?? [current.primary]} />
                </section>
            ) : null}
            {reviewed ? (
                <section aria-labelledby={formId + '-preview'}>
                    <h3 id={formId + '-preview'} className="text-sm font-bold">
                        {t('admin.proxyHosts.config.preview')}
                    </h3>
                    <p>{t(`admin.proxyHosts.upstreamPool.${reviewed.policy}`)}</p>
                    <PoolMembers members={reviewed.members} />
                    {reviewed.takesOwnership ? (
                        <p className="mt-4 text-sm text-muted">
                            {t('admin.proxyHosts.upstreamPool.claimNotice')}
                        </p>
                    ) : null}
                    <div className="mt-4 flex flex-wrap gap-2">
                        <button
                            type="button"
                            className={buttonClassName('secondary')}
                            disabled={busy}
                            onClick={() => handler.returnToEdit()}
                        >
                            {t('common.edit')}
                        </button>
                        <button
                            type="button"
                            className={buttonClassName('primary')}
                            disabled={busy}
                            onClick={() => handler.confirm()}
                        >
                            {t(
                                reviewed.takesOwnership
                                    ? 'admin.proxyHosts.upstreamPool.claimSave'
                                    : 'common.save',
                            )}
                        </button>
                    </div>
                </section>
            ) : (
                <form
                    className="grid gap-3"
                    onSubmit={(event) => {
                        event.preventDefault()
                        handler.review()
                    }}
                >
                    <CustomSelect
                        label={t('admin.proxyHosts.upstreamPool.policy')}
                        aria-label={t('admin.proxyHosts.upstreamPool.policy')}
                        value={draft.policy}
                        onValueChange={(policy) => {
                            if (policy === 'round_robin' || policy === 'first')
                                handler.updateDraft({ ...draft, policy })
                        }}
                        disabled={busy}
                        options={PROXY_UPSTREAM_POLICIES.map((value) => ({
                            value,
                            label: t(`admin.proxyHosts.upstreamPool.${value}`),
                        }))}
                    />
                    {draft.members.map((member, index) => {
                        const number = index + 1
                        const update = (patch: Partial<Pick<typeof member, 'host' | 'port'>>) =>
                            handler.updateDraft({
                                ...draft,
                                members: draft.members.map((entry) =>
                                    entry.key === member.key ? { ...entry, ...patch } : entry,
                                ),
                            })
                        return (
                            <fieldset
                                key={member.key}
                                className="grid min-w-0 gap-2 rounded-xl border border-border p-3"
                            >
                                <legend className="text-sm font-bold">
                                    {t('admin.proxyHosts.upstreamPool.member', { number })}
                                </legend>
                                <TextInput
                                    id={formId + member.key + '-host'}
                                    label={t('admin.proxyHosts.form.forwardHost')}
                                    value={member.host}
                                    maxLength={1024}
                                    disabled={busy}
                                    onChange={(event) => update({ host: event.target.value })}
                                />
                                <TextInput
                                    id={formId + member.key + '-port'}
                                    label={t('admin.proxyHosts.form.forwardPort')}
                                    value={member.port}
                                    inputMode="numeric"
                                    maxLength={5}
                                    disabled={busy}
                                    onChange={(event) => update({ port: event.target.value })}
                                />
                                <div className="flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        className={buttonClassName('secondary')}
                                        disabled={busy || index === 0}
                                        aria-label={t('admin.proxyHosts.upstreamPool.moveUpLabel', {
                                            number,
                                        })}
                                        onClick={() => handler.moveMember(index, -1)}
                                    >
                                        {t('admin.proxyHosts.upstreamPool.moveUp')}
                                    </button>
                                    <button
                                        type="button"
                                        className={buttonClassName('secondary')}
                                        disabled={busy || index === draft.members.length - 1}
                                        aria-label={t(
                                            'admin.proxyHosts.upstreamPool.moveDownLabel',
                                            { number },
                                        )}
                                        onClick={() => handler.moveMember(index, 1)}
                                    >
                                        {t('admin.proxyHosts.upstreamPool.moveDown')}
                                    </button>
                                    <button
                                        type="button"
                                        className={buttonClassName('secondary')}
                                        disabled={busy || draft.members.length === 1}
                                        aria-label={t('admin.proxyHosts.upstreamPool.removeLabel', {
                                            number,
                                        })}
                                        onClick={() => handler.deleteMember(index)}
                                    >
                                        {t('admin.proxyHosts.upstreamPool.remove')}
                                    </button>
                                </div>
                            </fieldset>
                        )
                    })}
                    <div className="flex flex-wrap gap-2">
                        <button
                            type="button"
                            className={buttonClassName('secondary')}
                            disabled={busy || draft.members.length === maxMembers}
                            onClick={() => handler.addMember()}
                        >
                            {t('admin.proxyHosts.upstreamPool.add')}
                        </button>
                        <button
                            type="submit"
                            className={buttonClassName('primary')}
                            disabled={busy || needsReload}
                        >
                            {t('admin.proxyHosts.config.preview')}
                        </button>
                    </div>
                </form>
            )}
        </div>
    )
}

function PoolMembers({
    members,
}: {
    readonly members: NonNullable<HostPoolSnapshot['pool']>['members']
}) {
    return (
        <ol className="list-decimal space-y-1 break-all pl-6">
            {members.map(({ host, port }) => (
                <li key={JSON.stringify([host, port])}>
                    {host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`}
                </li>
            ))}
        </ol>
    )
}
