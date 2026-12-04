import { Component, type ReactNode } from 'react'

import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { ModalActionButton } from '@/shared/Modal/Components/ModalActions.tsx'

interface AppViewErrorBoundaryProps {
    readonly children: ReactNode
    readonly onRetry?: () => void
    readonly compact?: boolean
}

/** Unmounts the failed app view while leaving the host and other app views active. */
export default class AppViewErrorBoundary extends Component<AppViewErrorBoundaryProps> {
    override state = { failed: false }

    static getDerivedStateFromError() {
        return { failed: true }
    }

    override render() {
        if (!this.state.failed) return this.props.children
        return (
            <AppViewRecovery
                compact={this.props.compact === true}
                onRetry={this.props.onRetry ?? (() => this.setState({ failed: false }))}
            />
        )
    }
}

function AppViewRecovery({ compact, onRetry }: { compact: boolean; onRetry: () => void }) {
    const { t } = useTranslationStore()
    return (
        <div
            className={
                compact
                    ? 'grid justify-items-start gap-1.5'
                    : 'flex flex-wrap items-center gap-3 rounded-xl border border-border p-3'
            }
        >
            <output className="text-sm text-muted">
                {t(compact ? 'appUi.hostTable.unavailable' : 'appUi.unavailable')}
            </output>
            <ModalActionButton variant="secondary" onClick={onRetry}>
                {t('common.retry')}
            </ModalActionButton>
        </div>
    )
}
