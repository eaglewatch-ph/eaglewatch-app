// e2e/employee-documents-type-change.spec.ts
//
// HR may change a document's TYPE in the profile's Documents tab Edit dialog. Changing it onto a type the employee already
// holds must be refused with the server's own sentence (the unique (employee, type) index answering 23505 through
// upsertDocumentRecord) and leave the record untouched; changing it onto an unused type must save and repaint the row.
//
// Fixture (fixtures/employee-documents-type-seed.ts): one synthetic guard with record A (NBI) and record B (Police); the
// unused type C is Drug Test. Rows are found by their synthetic document numbers. The dialog is a plain Radix dialog (no
// ConfirmActionDialog is involved, so the lazy-loaded `dialog()` helpers of the Vitest suites do not apply here).

import { test, expect as baseExpect, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'
import {
  seedEmployeeDocumentsType, DT_NUMBER_A, DT_NUMBER_B,
} from './fixtures/employee-documents-type-seed'

// A server action + router.refresh() against a dev server that compiles on demand, on a shared machine.
const expect = baseExpect.configure({ timeout: 20_000 })

const DUPLICATE_MESSAGE = /already has a record for that document type/

test.describe('Employee documents: change a record\'s type', () => {
  // The two tests share one fixture and the second builds on the first's end state: never parallel.
  test.describe.configure({ mode: 'serial' })
  let seed: Awaited<ReturnType<typeof seedEmployeeDocumentsType>>
  test.beforeAll(async () => { seed = await seedEmployeeDocumentsType() })
  test.afterAll(async () => { await seed?.cleanup() })

  const documentsTab = (id: string) => `/dashboard/admin/human-resources/employees/${id}?tab=documents`
  // The records table row for a document number (the 201 panel above it has no Edit buttons).
  const recordRow = (page: Page, number: string) =>
    page.getByRole('row').filter({ hasText: number }).filter({ has: page.getByRole('button', { name: 'Edit', exact: true }) })

  test('onto a type the employee already has: refused with the duplicate message, record unchanged after reload', async ({ page }) => {
    await gotoResilient(page, documentsTab(seed.employeeId))
    const rowA = recordRow(page, DT_NUMBER_A)
    await expect(rowA).toContainText(seed.a.label)

    await rowA.getByRole('button', { name: 'Edit', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit document' })
    await expect(dialog).toBeVisible()
    const typeSelect = dialog.getByLabel('Document type')
    await expect(typeSelect).toBeEnabled() // the type is editable while editing (no pending renewal, not a licence)
    await typeSelect.selectOption({ label: seed.b.label })
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()

    await expect(dialog.getByRole('alert')).toContainText(DUPLICATE_MESSAGE)
    await expect(dialog).toBeVisible() // a refusal keeps the dialog open

    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()

    // Reload: both records exactly as seeded, in the UI and in the database.
    await gotoResilient(page, documentsTab(seed.employeeId))
    await expect(recordRow(page, DT_NUMBER_A)).toContainText(seed.a.label)
    await expect(recordRow(page, DT_NUMBER_A)).not.toContainText(seed.b.label)
    await expect(recordRow(page, DT_NUMBER_B)).toContainText(seed.b.label)
    expect((await seed.readRecord(DT_NUMBER_A))?.document_type_id).toBe(seed.a.id)
    expect((await seed.readRecord(DT_NUMBER_B))?.document_type_id).toBe(seed.b.id)
  })

  test('onto an unused type: saves, and the row shows the new type', async ({ page }) => {
    await gotoResilient(page, documentsTab(seed.employeeId))
    const rowA = recordRow(page, DT_NUMBER_A)
    await expect(rowA).toContainText(seed.a.label)

    await rowA.getByRole('button', { name: 'Edit', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit document' })
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('Document type').selectOption({ label: seed.c.label })
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()

    await expect(dialog).toBeHidden()
    // router.refresh() repaints the table from the server: the row now carries type C (and no longer type A).
    await expect(recordRow(page, DT_NUMBER_A)).toContainText(seed.c.label)
    await expect(recordRow(page, DT_NUMBER_A)).not.toContainText(seed.a.label)
    await expect(recordRow(page, DT_NUMBER_B)).toContainText(seed.b.label)

    // Same record id, new type, same dates; the other record is untouched.
    const stored = await seed.readRecord(DT_NUMBER_A)
    expect(stored?.id).toBe(seed.recordAId)
    expect(stored?.document_type_id).toBe(seed.c.id)
    expect((await seed.readRecord(DT_NUMBER_B))?.document_type_id).toBe(seed.b.id)

    // And it survives a reload.
    await gotoResilient(page, documentsTab(seed.employeeId))
    await expect(recordRow(page, DT_NUMBER_A)).toContainText(seed.c.label)
  })
})
