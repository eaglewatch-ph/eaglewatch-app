// e2e/employee-documents-license-sync.spec.ts
//
// Entering the expiry of a Security License record by hand (HR Documents tab) also updates the employee's licence expiry
// (employees.license_expiry_date, the LESC date the expiry lists and the 201 panel read) and writes a hand-edit history
// event; saving a record without touching its date never moves the licence.
//
// Fixture (fixtures/employee-documents-license-seed.ts): one synthetic guard with a licence already on file and no
// Security License record. Test 1 adds the record with a later expiry; test 2 builds on it and edits only the number.
// The Add dialog is a plain Radix dialog (no ConfirmActionDialog), so the Vitest `dialog()` helpers do not apply here.

import { test, expect as baseExpect, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'
import { seedEmployeeDocumentsLicense, LS_NUMBER, LS_NUMBER_EDITED } from './fixtures/employee-documents-license-seed'

// A server action + router.refresh() against a dev server that compiles on demand, on a shared machine.
const expect = baseExpect.configure({ timeout: 20_000 })

// The 201 panel / history print dates with this idiom (lib/doc201/pdf/format.ts fileDateLabel); the dialog hint uses the long form.
const shortDate = (ymd: string) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
const longDate = (ymd: string) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })

test.describe('Employee documents: Security License expiry syncs the licence', () => {
  // Test 2 builds on test 1's end state: never parallel.
  test.describe.configure({ mode: 'serial' })
  let seed: Awaited<ReturnType<typeof seedEmployeeDocumentsLicense>>
  test.beforeAll(async () => { seed = await seedEmployeeDocumentsLicense() })
  test.afterAll(async () => { await seed?.cleanup() })

  const documentsTab = (id: string) => `/dashboard/admin/human-resources/employees/${id}?tab=documents`
  const panel = (page: Page) => page.locator('section').filter({ has: page.getByRole('heading', { name: '201 Files' }) })
  const recordRow = (page: Page, number: string) =>
    page.getByRole('row').filter({ hasText: number }).filter({ has: page.getByRole('button', { name: 'Edit', exact: true }) })

  test('adding a Security License record with an expiry updates the licence, the 201 panel and the 201 history', async ({ page }) => {
    await gotoResilient(page, documentsTab(seed.employeeId))
    await expect(panel(page)).toContainText(shortDate(seed.licenseOnFile))

    await page.getByRole('button', { name: 'Add document', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add document' })
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('Document type').selectOption({ label: seed.lescLabel })
    // The hint names the licence on file, then the save replaces it.
    await expect(dialog).toContainText(`on file: ${longDate(seed.licenseOnFile)}`)
    await dialog.getByLabel('Document number').fill(LS_NUMBER)
    await dialog.getByLabel('Expiry date').fill(seed.newExpiry)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    // Database: the licence moved with the record.
    expect(await seed.readLicense()).toBe(seed.newExpiry)
    expect((await seed.readRecord())?.expiry_date).toBe(seed.newExpiry)

    // The repainted 201 panel shows the new LESC date.
    await expect(panel(page)).toContainText(shortDate(seed.newExpiry))

    // 201 history: one hand-edit LESC row, old date struck through, new date after the arrow.
    await panel(page).getByText(/^201 history/).click()
    const historyRow = panel(page).locator('details div.px-4').filter({ hasText: 'Edited by hand' }).filter({ hasText: 'LESC' })
    await expect(historyRow).toHaveCount(1)
    await expect(historyRow).toContainText(shortDate(seed.licenseOnFile))
    await expect(historyRow).toContainText(shortDate(seed.newExpiry))
  })

  test('editing only the document number leaves the licence expiry unchanged', async ({ page }) => {
    await gotoResilient(page, documentsTab(seed.employeeId))
    const row = recordRow(page, LS_NUMBER)
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: 'Edit', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit document' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText(`on file: ${longDate(seed.newExpiry)}`)
    await dialog.getByLabel('Document number').fill(LS_NUMBER_EDITED)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    await expect(recordRow(page, LS_NUMBER_EDITED)).toBeVisible()
    const stored = await seed.readRecord()
    expect(stored?.document_number).toBe(LS_NUMBER_EDITED)
    expect(stored?.expiry_date).toBe(seed.newExpiry)
    expect(await seed.readLicense()).toBe(seed.newExpiry)
    await expect(panel(page)).toContainText(shortDate(seed.newExpiry))

    // No second hand-edit event: the history still has exactly the one LESC row from the first test.
    await panel(page).getByText(/^201 history/).click()
    await expect(panel(page).locator('details div.px-4').filter({ hasText: 'Edited by hand' })).toHaveCount(1)
  })
})
