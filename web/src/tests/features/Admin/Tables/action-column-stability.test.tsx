import { afterEach, expect, test } from 'bun:test'
import { useState } from 'react'
import renderLogicHook from '@/tests/Helpers/renderLogicHook.tsx'
import useCertificatesTableColumns from '@/features/Admin/CertificateManagement/Components/CertificatesTable/Hooks/useCertificatesTableColumns.ts'
import useRolesTableColumns from '@/features/Admin/RoleManagement/Components/RolesTable/Hooks/useRolesTableColumns.ts'
import useAccessPoliciesTableColumns from '@/features/Admin/AccessPolicyManagement/Components/AccessPoliciesTable/Hooks/useAccessPoliciesTableColumns.ts'

let dispose: (() => Promise<void>) | undefined
afterEach(async () => {
    await dispose?.()
    dispose = undefined
})

const handler = () => {}

// A table renders a cell callback as a component, so new columns remount every row's action cell
// and close an open row menu. A new props object with the same values must keep the columns.
async function expectStableColumns(useColumns: () => unknown) {
    const hook = await renderLogicHook(() => {
        const [renders, setRenders] = useState(0)
        return { columns: useColumns(), rerender: () => setRenders(renders + 1) }
    })
    dispose = hook.dispose
    const before = hook.current.columns
    await hook.run((value) => value.rerender())
    expect(hook.current.columns).toBe(before)
}

test('certificate, role and access policy tables keep their columns across rerenders', async () => {
    await expectStableColumns(() =>
        useCertificatesTableColumns({
            certificates: [],
            loading: false,
            canCreate: true,
            canIssue: true,
            canRenew: true,
            canUpdate: true,
            canDelete: true,
            isPending: false,
            onCreate: handler,
            onRequest: handler,
            onDetails: handler,
            onRenew: handler,
            onReplace: handler,
            onDelete: handler,
        }),
    )
    await dispose?.()
    await expectStableColumns(() =>
        useRolesTableColumns({
            canDelete: true,
            canUpdate: true,
            onDelete: handler,
            onEdit: handler,
        }),
    )
    await dispose?.()
    await expectStableColumns(() =>
        useAccessPoliciesTableColumns({
            canDelete: true,
            canUpdate: true,
            canViewCredentials: true,
            isPending: false,
            onCredentials: handler,
            onDelete: handler,
            onEdit: handler,
        }),
    )
})
