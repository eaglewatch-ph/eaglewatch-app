// e2e/employee-documents-license-followups.spec.ts
//
// The licence follow-ups to the Security License sync (docs/superpowers/plans/2026-11-05-doc201-license-followups.md):
//   1. HR Documents tab: a Security License record whose expiry differs from the licence on file shows "Licence on file"
//      and "Sync licence from this record"; confirming (ConfirmActionDialog) moves the licence, writes an 'Edited by hand'
//      LESC event in the 201 history, and the button goes away. Forward case only (record later than the licence).
//   2. Supervisor Profile tab: changing the Date of Expiry field and saving writes the licence and a hand-edit history
//      event; a second save without a reload (B -> C) also succeeds (the form's compare-and-swap baseline advances).
//   3. Deployment > Expiring Files > All Records: Edit on a Security License row shows the licence "on file" hint.
//
// Fixture (fixtures/employee-documents-license-followups-seed.ts): three synthetic guards, one per test, so the tests are
// independent of each other. ConfirmActionDialog is an AlertDialog (role alertdialog) mounted lazily: every assertion
// awaits it (auto-waiting expect) before touching its buttons, never a bare click.
//
// Runs on the private-stack e2e harness (CI: label run-e2e). Not runnable against the shared e2e-ci stack (stale schema).

import { test, expect as baseExpect, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'
import {
  seedEmployeeDocumentsLicenseFollowups, LF_SYNC_NUMBER, LF_FILES_NUMBER,
} from './fixtures/employee-documents-license-followups-seed'

// A server action + router.refresh() against a dev server that compiles on demand, on a shared machine.
const expect = baseExpect.configure({ timeout: 20_000 })

// The 201 panel / history print dates with this idiom (lib/doc201/pdf/format.ts fileDateLabel); the dialog hint uses the long form.
const shortDate = (ymd: string) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
const longDate = (ymd: string) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })

const profileTab = (id: string) => `/dashboard/admin/human-resources/employees/${id}?tab=supervisor-profile`
const documentsTab = (id: string) => `/dashboard/admin/human-resources/employees/${id}?tab=documents`
const panel = (page: Page) => page.locator('section').filter({ has: page.getByRole('heading', { name: '201 Files' }) })
const recordRow = (page: Page, number: string) =>
  page.getByRole('row').filter({ hasText: number }).filter({ has: page.getByRole('button', { name: 'Edit', exact: true }) })
const handRows = (page: Page) => panel(page).locator('details div.px-4').filter({ hasText: 'Edited by hand' }).filter({ hasText: 'LESC' })

test.describe('Employee documents: licence follow-ups', () => {
  test.describe.configure({ mode: 'serial' })
  let seed: Awaited<ReturnType<typeof seedEmployeeDocumentsLicenseFollowups>>
  test.beforeAll(async () => { seed = await seedEmployeeDocumentsLicenseFollowups() })
  test.afterAll(async () => { await seed?.cleanup() })

  test('HR Documents tab: a record that differs from the licence offers the sync; confirming moves the licence and the button goes away', async ({ page }) => {
    const { sync, dates } = seed
    await gotoResilient(page, documentsTab(sync.employeeId))
    const row = recordRow(page, LF_SYNC_NUMBER)
    await expect(row).toBeVisible()
    // The row prints its dates the profile way (PHT long form); the confirm dialog's title below stays the raw YYYY-MM-DD.
    await expect(row).toContainText(longDate(dates.recordExpiry))
    await expect(row).toContainText(`Licence on file: ${longDate(dates.licenseOnFile)}`)
    const syncButton = row.getByRole('button', { name: 'Sync licence from this record', exact: true })
    await expect(syncButton).toBeVisible()
    expect(await sync.readLicense()).toBe(dates.licenseOnFile)

    await syncButton.click()
    // ConfirmActionDialog: await the dialog, then press its confirm button.
    const confirm = page.getByRole('alertdialog')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText(`from ${dates.licenseOnFile} to ${dates.recordExpiry}`)
    await confirm.getByRole('button', { name: 'Sync licence', exact: true }).click()
    await expect(confirm).toBeHidden()

    // Database: the licence moved to the record's date, with one hand-edit event old -> new.
    await expect.poll(() => sync.readLicense()).toBe(dates.recordExpiry)
    expect(await sync.readHandEvents()).toEqual([{ old_expiry: dates.licenseOnFile, new_expiry: dates.recordExpiry }])

    // The repainted tab: no mismatch hint and no button any more.
    await expect(row.getByRole('button', { name: 'Sync licence from this record' })).toHaveCount(0)
    await expect(row).not.toContainText('Licence on file')

    // 201 panel and history: the new LESC date, and one 'Edited by hand' row (old struck through, new after the arrow).
    await expect(panel(page)).toContainText(shortDate(dates.recordExpiry))
    await panel(page).getByText(/^201 history/).click()
    await expect(handRows(page)).toHaveCount(1)
    await expect(handRows(page)).toContainText(shortDate(dates.licenseOnFile))
    await expect(handRows(page)).toContainText(shortDate(dates.recordExpiry))

    // Source filter: the "By hand" chip keeps the new entry, "Import" hides it, "All" brings it back.
    const sourceChip = (name: string) => panel(page).getByRole('group', { name: 'Filter 201 history by source' }).getByRole('button', { name })
    await sourceChip('By hand').click()
    await expect(sourceChip('By hand')).toHaveAttribute('aria-pressed', 'true')
    await expect(handRows(page)).toHaveCount(1)
    // This guard has no import events (the hand sync is the only one), so the Import chip counts 0 and is disabled:
    // the hand entry is not an import entry.
    await expect(sourceChip('Import (0)')).toBeDisabled()
    await sourceChip('All').click()
    await expect(handRows(page)).toHaveCount(1)

    // And it survives a reload (still no button).
    await gotoResilient(page, documentsTab(sync.employeeId))
    await expect(recordRow(page, LF_SYNC_NUMBER)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sync licence from this record' })).toHaveCount(0)
  })

  test('Supervisor Profile tab: saving a new Date of Expiry writes the licence and a history entry; a second save without reload also succeeds', async ({ page }) => {
    const { profile, dates } = seed
    await gotoResilient(page, profileTab(profile.employeeId))
    // The label has no htmlFor, so address the field by its name.
    const expiry = page.locator('input[name="license_expiry_date"]')
    await expect(expiry).toHaveValue(dates.licenseOnFile)
    const save = page.getByRole('button', { name: 'Save Supervisor Profile', exact: true })

    // A -> B
    await expiry.fill(dates.editB)
    await save.click()
    await expect.poll(() => profile.readLicense()).toBe(dates.editB)
    await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
    await expect(save).toBeEnabled()

    // B -> C, same page instance (no reload): the CAS baseline must have advanced to B.
    await expiry.fill(dates.editC)
    await save.click()
    await expect.poll(() => profile.readLicense()).toBe(dates.editC)
    await expect(page.getByText(/changed since you opened this page/)).toHaveCount(0)
    expect(await profile.readHandEvents()).toEqual([
      { old_expiry: dates.licenseOnFile, new_expiry: dates.editB },
      { old_expiry: dates.editB, new_expiry: dates.editC },
    ])

    // The 201 history on the Documents tab lists both hand edits (and the 201 panel the final date).
    await gotoResilient(page, documentsTab(profile.employeeId))
    await expect(panel(page)).toContainText(shortDate(dates.editC))
    await panel(page).getByText(/^201 history/).click()
    await expect(handRows(page)).toHaveCount(2)
  })

  test('Expiring Files: Edit on a Security License row shows the licence on file', async ({ page }) => {
    const { files, dates } = seed
    await gotoResilient(page, `/dashboard/admin/deployment/expiring-files?tab=records&window=all&guard=${files.employeeId}`)
    // All Records is one list now: Edit is an item of the row's "Action ···" menu, not a button of its own.
    const row = page.getByRole('row').filter({ hasText: LF_FILES_NUMBER })
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: /^Action ··· for / }).click()
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit document' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText(`on file: ${longDate(dates.filesLicense)}`)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
    // Opening the dialog changed nothing.
    expect(await files.readLicense()).toBe(dates.filesLicense)
    expect(await files.readHandEvents()).toEqual([])
  })
})
