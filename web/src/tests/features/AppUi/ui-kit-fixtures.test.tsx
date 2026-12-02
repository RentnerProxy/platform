import { afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import uiKitFixtures from '@rentnerproxy/app-contracts/ui-kit-fixtures.json'
import withTestLanguage from '@/tests/Helpers/withTestLanguage.tsx'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'https://platform.test/' })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { createRemoteUiStore } = await import('@/lib/AppUi/remote-tree.ts')
const { default: RemoteAppView } =
    await import('@/features/AppUi/Components/RemoteAppView/index.tsx')

type Node = { readonly id: string; readonly element: string; readonly [key: string]: unknown }

// Elements that only live inside one parent are drawn inside it, as an app would place them.
const parents: Record<string, Node> = {
    'ui-tab-panel': {
        id: '900',
        type: 1,
        element: 'ui-tabs',
        properties: { label: 'Sections', value: 'overview' },
        children: [],
    },
    'ui-description-item': {
        id: '900',
        type: 1,
        element: 'ui-description-list',
        children: [],
    },
}

function placed(node: Node) {
    const parent = parents[node.element]
    return parent ? { ...parent, children: [node] } : node
}

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
    document.body.innerHTML = ''
})

describe('shared UI kit fixtures', () => {
    test('cover every element the platform draws', () => {
        const elements = new Set(uiKitFixtures.cases.map(({ element }) => element))
        expect(elements.size).toBe(27)
    })

    for (const fixture of [...uiKitFixtures.cases, ...uiKitFixtures.selectLengthCases]) {
        test(fixture.title, async () => {
            const store = createRemoteUiStore()
            const accepted = store.apply([[0, '~', placed(fixture.document as Node), 0]])
            expect(accepted).toBe(fixture.valid)
            if (!fixture.valid) return

            const container = document.createElement('div')
            document.body.append(container)
            const root = createRoot(container)
            cleanup = async () => act(async () => root.unmount())
            await act(async () =>
                root.render(withTestLanguage(<RemoteAppView store={store} onEvent={() => {}} />)),
            )
            // The platform drew the element instead of its loading skeleton.
            expect(document.querySelector('output[aria-busy="true"]')).toBeNull()
            expect(document.body.innerHTML.length).toBeGreaterThan(0)
            const properties = fixture.document.properties
            const selected = properties?.options?.find(({ value }) => value === properties.value)
            if (selected) expect(container.textContent).toContain(selected.label)
        })
    }

    for (const { title, document, valid } of uiKitFixtures.selectLengthCases) {
        test(`select property updates: ${title}`, () => {
            const store = createRemoteUiStore()
            const { id, properties } = document
            expect(
                store.apply([
                    [
                        0,
                        '~',
                        { ...document, properties: { ...properties, value: null, options: [] } },
                        0,
                    ],
                ]),
            ).toBeTrue()
            const before = store.tree()
            expect(
                store.apply([
                    [3, id, 'value', properties.value],
                    [3, id, 'options', properties.options],
                ]),
            ).toBe(valid)
            if (valid) expect(store.get(id)).toMatchObject({ properties })
            else expect(store.tree()).toBe(before)
        })
    }
})
