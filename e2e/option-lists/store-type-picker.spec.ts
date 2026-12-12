import { test, expect } from '../fixtures/test'
import { gotoResilient } from '../fixtures/nav'
import { admin, uniq, exactOption, picker, toastWith } from '../fixtures/managed-picker'

// The STORE TYPE picker (StoreTypeCombobox on the store form) and the Store Types page's Recent changes, end to end as
// the admin: add inline, rename onto another type (merge + confirm), toast Undo, and Undo from the page's Recent changes
// with the restored row visible afterwards (the StoreTypesTable renders its prop, so the page's router.refresh shows it).
//
// Fixtures are service-role rows named `E2E ST <stamp> …`; afterAll deletes every type carrying the stamp. (The merge
// journal, option_list_changes, is insert-only even for the service role, so its rows stay; every change this spec makes
// is undone, so none is left blocking an older one.)
const STORE_FORM = '/dashboard/admin/master-lists/stores/new'
const TYPES_PAGE = '/dashboard/admin/master-lists/store-types'
const TYPE = 'Store Type'
const run = `E2E ST ${uniq()}`
const name = (s: string) => `${run} ${s}`

// Merges are serialised per list (newest-first undo): never run these two in parallel.
test.describe.configure({ mode: 'serial' })

test.describe('managed store-type picker + Store Types page', () => {
  const sb = admin()

  async function insertType(label: string) {
    const { error } = await sb.from('store_types').insert({ name: label })
    expect(error, `seed store type ${label}`).toBeNull()
  }
  const typeRow = async (label: string) => (await sb.from('store_types').select('id, name').eq('name', label)).data ?? []

  test.beforeAll(async () => {
    await insertType(name('Target'))
    await insertType(name('Page Src'))
    await insertType(name('Page Dst'))
  })

  test.afterAll(async () => {
    const { error } = await sb.from('store_types').delete().ilike('name', `${run}%`)
    expect(error, `cleanup of ${run} store types (a failure here leaks rows)`).toBeNull()
  })

  test('add inline, merge with confirm, then toast Undo', async ({ page }) => {
    test.slow() // cold Turbopack compile of the store form + several picker round trips: 3x the default timeout
    const alpha = name('Alpha')
    const { trigger, search, find } = picker(page, TYPE)
    await gotoResilient(page, STORE_FORM)

    // Add: the new type appears in the list and is selected, and it is really in the table.
    await find(alpha)
    await page.getByRole('option', { name: `Add “${alpha}” as a new store type` }).click()
    await expect(trigger).toContainText(alpha, { timeout: 15_000 }) // the add round trip, like every other write here
    await expect.poll(async () => (await typeRow(alpha)).length).toBe(1)

    // Rename the selected type onto another one: confirm, merge, the selection follows into the target.
    await find(alpha)
    await page.getByRole('button', { name: `Rename ${alpha}`, exact: true }).click()
    const edit = page.getByRole('textbox', { name: `New name for ${alpha}` })
    await edit.fill(name('Target'))
    await edit.press('Enter')
    const confirm = page.getByRole('alertdialog')
    await expect(confirm.getByRole('heading', { name: `Merge “${alpha}” into “${name('Target')}”?` })).toBeVisible()
    await confirm.getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(toastWith(page, `Merged into “${name('Target')}”`)).toBeVisible({ timeout: 15_000 })
    await expect(trigger).toContainText(name('Target'))
    await expect.poll(async () => (await typeRow(alpha)).length).toBe(0)

    // Undo from the toast: the merged-away type is back (table and list) and selected again.
    await toastWith(page, 'Merged into').getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(trigger).toContainText(alpha, { timeout: 15_000 })
    await expect.poll(async () => (await typeRow(alpha)).length).toBe(1)
    await find(alpha)
    await expect(page.getByRole('option', { name: exactOption(alpha) })).toHaveCount(1)
    await expect(search).toBeVisible()
  })

  test('merge, then Undo from the Store Types page Recent changes: the restored row shows after the refresh', async ({ page }) => {
    test.slow() // cold compile of two pages + a merge and an Undo
    const src = name('Page Src')
    const dst = name('Page Dst')
    const { find } = picker(page, TYPE)
    await gotoResilient(page, STORE_FORM)
    await find(src)
    await page.getByRole('button', { name: `Rename ${src}`, exact: true }).click()
    const edit = page.getByRole('textbox', { name: `New name for ${src}` })
    await edit.fill(dst)
    await edit.press('Enter')
    await page.getByRole('alertdialog').getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(toastWith(page, `Merged into “${dst}”`)).toBeVisible({ timeout: 15_000 })
    await expect.poll(async () => (await typeRow(src)).length).toBe(0)

    // The Store Types page: the merged-away row is gone, the target is listed.
    await gotoResilient(page, TYPES_PAGE)
    const cell = (label: string) => page.getByRole('cell', { name: label, exact: true })
    await expect(cell(dst)).toHaveCount(1)
    await expect(cell(src)).toHaveCount(0)

    // Recent changes -> Undo -> confirm. The dialog closes the confirm only once the undo finished.
    await page.getByRole('button', { name: 'Recent changes', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: /Recent changes to store types/ })
    const undoBtn = dialog.getByRole('button', { name: `Undo: Merged “${src}” into “${dst}”`, exact: true })
    await undoBtn.click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(page.getByRole('alertdialog')).toBeHidden({ timeout: 15_000 })
    await expect(undoBtn).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // The page repainted: the restored type is a row again, with no reload on our side. (Proves the StoreTypesTable refresh.)
    await expect(cell(src)).toHaveCount(1, { timeout: 15_000 })
    await expect(cell(dst)).toHaveCount(1)
    await expect.poll(async () => (await typeRow(src)).length).toBe(1)
  })
})
