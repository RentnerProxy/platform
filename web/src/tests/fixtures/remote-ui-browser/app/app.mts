// The fixture app: React and @rentnerproxy/app-ui in the sandboxed frame, drawn by the platform.
import {
    Badge,
    Button,
    Dialog,
    Form,
    FormActions,
    mountAppUi,
    NumberField,
    PageHeader,
    Stack,
    TabPanel,
    Tabs,
    Text,
    useAppContext,
    useToast,
} from '@rentnerproxy/app-ui/react'
import { createElement as h, useState } from 'react'

type Saved = { readonly values: { readonly interval: number }; readonly version: string }

/** The app's dialog root: the platform draws it as its own dialog, with title and body. */
function FixtureDialog() {
    const context = useAppContext()
    return h(
        Dialog,
        { heading: 'Fixture dialog', description: `Locale ${context?.locale ?? 'none'}` },
        h(
            Stack,
            { gap: 'md' },
            h(Text, null, 'Dialog body'),
            h(Button, { label: 'First action', onPress: () => {} }),
            h(Button, { label: 'Second action', onPress: () => {} }),
        ),
    )
}

function RemoteFixture() {
    const context = useAppContext()
    return context?.route === 'dialog' ? h(FixtureDialog) : h(FixturePage)
}

function FixturePage() {
    const [checks, setChecks] = useState(0)
    const [saved, setSaved] = useState<Saved>({ values: { interval: 60 }, version: 'v1' })
    const [pending, setPending] = useState(false)
    const toast = useToast()
    const context = useAppContext()
    return h(
        Stack,
        { gap: 'md' },
        h(
            PageHeader,
            {
                heading: 'Remote fixture',
                description: `Locale ${context?.locale ?? 'none'} · Theme ${context?.theme ?? 'none'}`,
            },
            h(Button, {
                slot: 'actions',
                label: 'Check now',
                onPress: () => {
                    setChecks((count) => count + 1)
                    toast({ tone: 'success', text: 'Checked' })
                },
            }),
        ),
        h(Badge, { tone: checks > 0 ? 'positive' : 'neutral', label: `Checks ${checks}` }),
        h(
            Tabs,
            { label: 'Sections', value: 'overview' },
            h(TabPanel, { value: 'overview', label: 'Overview' }, h(Text, null, 'Overview panel')),
            h(
                TabPanel,
                { value: 'settings', label: 'Settings' },
                h(
                    Form,
                    {
                        id: 'policy',
                        values: saved.values,
                        version: saved.version,
                        pending,
                        // The app answers a save like a backend would: briefly pending, then saved.
                        onSubmit: ({ values }) => {
                            setPending(true)
                            setTimeout(() => {
                                setSaved({
                                    values: { interval: Number(values.interval) },
                                    version: `v${Date.now()}`,
                                })
                                setPending(false)
                            }, 20)
                        },
                    },
                    h(NumberField, {
                        name: 'interval',
                        label: 'Interval',
                        required: true,
                        min: 30,
                        max: 3600,
                        step: 30,
                    }),
                    h(FormActions, {
                        form: 'policy',
                        saveLabel: 'Save',
                        discardLabel: 'Discard',
                        dirtyLabel: 'Unsaved changes',
                    }),
                ),
            ),
        ),
        h(Text, null, `Saved interval ${saved.values.interval}`),
    )
}

mountAppUi(h(RemoteFixture))
