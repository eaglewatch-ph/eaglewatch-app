import { test, expect, type Page } from '../fixtures/test'
import { gotoResilient } from '../fixtures/nav'

const NEW = '/dashboard/admin/clients/detachments/new'
// Unique per test run: parallel workers (and --repeat-each) can start in the same millisecond.
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
// Anchored: the action row "Add “<stamp> Renamed” as a new city" also contains the name.
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const exactOption = (label: string) => new RegExp(`^${esc(label)}(\\b|$)`)

function city(page: Page) {
  const trigger = page.getByRole('button', { name: 'City', exact: true })
  const search = page.getByRole('combobox', { name: 'Search City' })
  // The trigger toggles the menu, so a click while it is still open would close it. Wait for the
  // closed state first (an add / a toast click closes it asynchronously), then open.
  async function open() {
    await expect(trigger).toHaveAttribute('aria-expanded', 'false', { timeout: 15_000 }) // the last write settles first
    await trigger.click()
    await expect(search).toBeVisible()
  }
  return { trigger, search, open }
}

test.describe('managed City picker', () => {
  test('add, rename, then delete a city from the dropdown', async ({ page }) => {
    const stamp = `E2E City ${uniq()}`
    const { trigger, search, open } = city(page)
    await gotoResilient(page, NEW)
    await open()
    await search.fill(stamp)
    await page.getByRole('option', { name: `Add “${stamp}” as a new city` }).click()
    await expect(trigger).toContainText(stamp, { timeout: 15_000 })

    await open()
    await search.fill(stamp)
    await page.getByRole('button', { name: `Rename ${stamp}`, exact: true }).click()
    const edit = page.getByRole('textbox', { name: `New name for ${stamp}` })
    await edit.fill(`${stamp} Renamed`)
    await edit.press('Enter')                       // unused → no confirm
    await expect(trigger).toContainText(`${stamp} Renamed`, { timeout: 15_000 })

    // Any successful rename (unused or confirmed) closes the menu and hands focus back to the trigger.
    await expect(trigger).toHaveAttribute('aria-expanded', 'false', { timeout: 15_000 })
    await expect(trigger).toBeFocused()
    await open()
    await search.fill(`${stamp} Renamed`)
    await page.getByRole('button', { name: `Delete ${stamp} Renamed`, exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
    await open()
    await search.fill(`${stamp} Renamed`)
    await expect(page.getByRole('option', { name: exactOption(`${stamp} Renamed`) })).toHaveCount(0)
    // Positive control: the Add row only appears when nothing matches, so it proves the entry is gone.
    await expect(page.getByRole('option', { name: `Add “${stamp} Renamed” as a new city` })).toBeVisible()
  })

  test('undo a rename from the toast, then undo a delete from Recent changes', async ({ page }) => {
    const s = `E2E Undo ${uniq()}`
    const { trigger, search, open } = city(page)
    const confirmDelete = () => page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
    await gotoResilient(page, NEW)
    await open()
    await search.fill(s)
    await page.getByRole('option', { name: `Add “${s}” as a new city` }).click()
    await expect(trigger).toContainText(s, { timeout: 15_000 }) // write round trips: 15 s, like the other picker specs

    // Rename (unused → no confirm), then Undo from the toast: the old name comes back, selected.
    await open()
    await search.fill(s)
    await page.getByRole('button', { name: `Rename ${s}`, exact: true }).click()
    const edit = page.getByRole('textbox', { name: `New name for ${s}` })
    await edit.fill(`${s} B`)
    await edit.press('Enter')
    await expect(trigger).toContainText(`${s} B`, { timeout: 15_000 })
    await page.locator('[data-sonner-toast]').getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(trigger).not.toContainText(`${s} B`, { timeout: 15_000 })
    await expect(trigger).toContainText(s)

    // The list itself agrees: the renamed entry is gone and the original is back (exactly one).
    await open()
    await search.fill(s)
    await expect(page.getByRole('option', { name: exactOption(`${s} B`) })).toHaveCount(0)
    await expect(page.getByRole('option', { name: exactOption(s) })).toHaveCount(1)

    // Delete it, then undo the delete from Recent changes (with its confirm).
    await page.getByRole('button', { name: `Delete ${s}`, exact: true }).click()
    await confirmDelete()
    await open()
    await page.getByRole('button', { name: 'Recent changes', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: /Recent changes/ })
    const undoDelete = dialog.getByRole('button', { name: `Undo: Deleted “${s}”`, exact: true })
    await undoDelete.click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Undo', exact: true }).click()
    // Only a FINISHED undo closes the confirm and reloads the journal, where an undone row loses its
    // Undo button. (A bare "Undid change #" text is already on screen from the rename undo above.)
    // The undo is a server action: give a cold, loaded dev server room (matches the other confirm-dialog specs).
    await expect(page.getByRole('alertdialog')).toBeHidden({ timeout: 15_000 })
    await expect(undoDelete).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // The entry is back; then clean up by deleting it again.
    await open()
    await search.fill(s)
    await expect(page.getByRole('option', { name: exactOption(s) })).toHaveCount(1)
    await page.getByRole('button', { name: `Delete ${s}`, exact: true }).click()
    await confirmDelete()
    // The cleanup delete finished: the entry is gone (positive control: the Add row only shows when nothing matches).
    await open()
    await search.fill(s)
    await expect(page.getByRole('option', { name: exactOption(s) })).toHaveCount(0)
    await expect(page.getByRole('option', { name: `Add “${s}” as a new city` })).toBeVisible()
  })
})
