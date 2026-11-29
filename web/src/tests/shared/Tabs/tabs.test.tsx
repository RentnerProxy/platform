import { afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Root } from 'react-dom/client'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const { act, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { default: Tabs } = await import('@/shared/Tabs/index.tsx')

let root: Root | null = null
const items = [
    { id: 'general', label: 'General' },
    { id: 'security', label: 'Security', invalid: true },
    { id: 'advanced', label: 'Advanced' },
]

function Harness({ disabled = false }: { disabled?: boolean }) {
    const [value, setValue] = useState('general')
    return (
        <Tabs
            idPrefix="host"
            label="Host settings"
            items={items}
            value={value}
            onChange={setValue}
            disabled={disabled}
            invalidLabel="Some tabs have errors"
        />
    )
}

async function render(disabled = false) {
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root?.render(<Harness disabled={disabled} />))
    return container
}

function tab(id: string) {
    return document.getElementById(`host-tab-${id}`) as HTMLButtonElement
}

async function key(element: HTMLElement, value: string) {
    await act(async () => {
        element.dispatchEvent(
            new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: value }),
        )
    })
}

afterEach(async () => {
    await act(async () => root?.unmount())
    root = null
    document.body.replaceChildren()
})

describe('Tabs', () => {
    test('links each tab to its panel and keeps one tab in the tab order', async () => {
        const container = await render()
        expect(container.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe(
            'Host settings',
        )
        expect(tab('general').getAttribute('aria-controls')).toBe('host-panel-general')
        expect(tab('general').getAttribute('aria-selected')).toBe('true')
        expect(tab('general').tabIndex).toBe(0)
        expect(tab('security').tabIndex).toBe(-1)
        expect(tab('security').getAttribute('aria-describedby')).toBe('host-tab-error')
        expect(document.getElementById('host-tab-error')?.textContent).toBe(
            'Some tabs have errors',
        )
        expect(tab('general').hasAttribute('aria-describedby')).toBeFalse()
    })

    test('moves with arrow keys, wraps around and jumps with Home and End', async () => {
        await render()
        await key(tab('general'), 'ArrowLeft')
        expect(tab('advanced').getAttribute('aria-selected')).toBe('true')
        expect(document.activeElement).toBe(tab('advanced'))
        await key(tab('advanced'), 'ArrowRight')
        expect(tab('general').getAttribute('aria-selected')).toBe('true')
        await key(tab('general'), 'End')
        expect(tab('advanced').getAttribute('aria-selected')).toBe('true')
        await key(tab('advanced'), 'Home')
        expect(tab('general').getAttribute('aria-selected')).toBe('true')
        await key(tab('general'), 'Enter')
        expect(tab('general').getAttribute('aria-selected')).toBe('true')
    })

    test('selects a clicked tab and blocks all tabs while disabled', async () => {
        await render()
        await act(async () => tab('security').click())
        expect(tab('security').getAttribute('aria-selected')).toBe('true')
        await act(async () => root?.unmount())
        document.body.replaceChildren()
        await render(true)
        expect(items.every(({ id }) => tab(id).disabled)).toBeTrue()
    })
})
