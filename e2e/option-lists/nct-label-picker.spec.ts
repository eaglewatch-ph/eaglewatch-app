import { test, expect } from '../fixtures/test'
import { gotoResilient } from '../fixtures/nav'
import { admin, uniq, esc, exactOption, picker, toastWith } from '../fixtures/managed-picker'

// The non-conforming-tag LABEL picker (NctLabelCombobox on the tag form) and the Labels page's Recent changes, end to end
// as the admin: add inline, rename onto another ACTIVE label (merge + confirm), toast Undo, Undo from the Labels page
// (the restored row must show up after the page's router.refresh), a locked system label offers no Rename / Delete, and a
// rename onto a TURNED-OFF label is refused.
//
// Fixtures are service-role rows named `E2E Lbl <stamp> …`; afterAll deletes every label carrying the stamp. (The
// merge journal, option_list_changes, is insert-only even for the service role, so its rows stay; every change this spec
// makes is undone, so none is left blocking an older one.)
const TAG_FORM = `/dashboard/admin/non-conforming-tags/new?employee=${process.env.E2E_TEST_GUARD_ID}`
const LABELS_PAGE = '/dashboard/admin/non-conforming-tags/labels'
const LABEL = 'Label of Tag'
const run = `E2E Lbl ${uniq()}`
const name = (s: string) => `${run} ${s}`

// Merges are serialised per list (newest-first undo): never run these two in parallel.
test.describe.configure({ mode: 'serial' })

test.describe('managed tag-label picker + Labels page', () => {
  const sb = admin()
  let systemLabel = ''

  async function insertLabel(label: string, active = true) {
    const { error } = await sb.from('non_conforming_tag_labels').insert({ label, sort_order: 0, active })
    expect(error, `seed label ${label}`).toBeNull()
  }
  const labelRow = async (label: string) =>
    (await sb.from('non_conforming_tag_labels').select('id, label, active').eq('label', label)).data ?? []

  test.beforeAll(async () => {
    const { data: sys } = await sb.from('non_conforming_tag_labels').select('label').eq('system_key', 'rehire_clearance').eq('active', true)
    expect(sys?.length, 'the seeded rehire_clearance system (locked) label').toBe(1)
    systemLabel = sys![0].label
    await insertLabel(name('Target'))
    await insertLabel(name('Off'), false)
    await insertLabel(name('Page Src'))
    await insertLabel(name('Page Dst'))
  })

  test.afterAll(async () => {
    const { error } = await sb.from('non_conforming_tag_labels').delete().ilike('label', `${run}%`)
    expect(error, `cleanup of ${run} labels (a failure here leaks rows)`).toBeNull()
  })

  test('add inline, lock icons, merge with confirm, toast Undo, and a turned-off target is refused', async ({ page }) => {
    test.slow() // cold Turbopack compile of the tag form + several picker round trips: 3x the default timeout
    const alpha = name('Alpha')
    const { trigger, search, find } = picker(page, LABEL)
    await gotoResilient(page, TAG_FORM)

    // Add: the new label appears in the list and is selected, and it is really in the table (active).
    await find(alpha)
    await page.getByRole('option', { name: `Add “${alpha}” as a new label` }).click()
    await expect(trigger).toContainText(alpha, { timeout: 15_000 }) // the add round trip, like every other write here
    await expect.poll(async () => (await labelRow(alpha)).map((r) => r.active)).toEqual([true])

    // A system (locked) label is listed with a lock and no Rename / Delete; a normal one next to it has both
    // (the positive control: the zero counts below can only be 0 because of the lock).
    await find(run)
    await expect(page.getByRole('button', { name: `Rename ${name('Target')}`, exact: true })).toHaveCount(1)
    await expect(page.getByRole('button', { name: `Delete ${name('Target')}`, exact: true })).toHaveCount(1)
    await search.fill(systemLabel)
    await expect(page.getByRole('option', { name: exactOption(systemLabel) })).toHaveCount(1)
    await expect(page.getByRole('img', { name: /can’t be renamed or deleted/ })).toHaveCount(1)
    await expect(page.getByRole('button', { name: `Rename ${systemLabel}`, exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: `Delete ${systemLabel}`, exact: true })).toHaveCount(0)

    // Rename the selected label onto another ACTIVE label: confirm, merge, the selection follows into the target.
    await search.fill(alpha)
    await page.getByRole('button', { name: `Rename ${alpha}`, exact: true }).click()
    const edit = page.getByRole('textbox', { name: `New name for ${alpha}` })
    await edit.fill(name('Target'))
    await edit.press('Enter')
    const confirm = page.getByRole('alertdialog')
    await expect(confirm.getByRole('heading', { name: `Merge “${alpha}” into “${name('Target')}”?` })).toBeVisible()
    await confirm.getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(toastWith(page, `Merged into “${name('Target')}”`)).toBeVisible({ timeout: 15_000 })
    await expect(trigger).toContainText(name('Target'))
    await expect.poll(async () => (await labelRow(alpha)).length).toBe(0)

    // Undo from the toast: the merged-away label is back (same name, in the table and the list) and selected again.
    await toastWith(page, 'Merged into').getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(trigger).toContainText(alpha, { timeout: 15_000 })
    await expect.poll(async () => (await labelRow(alpha)).length).toBe(1)
    await find(alpha)
    await expect(page.getByRole('option', { name: exactOption(alpha) })).toHaveCount(1)

    // A turned-off label is not in the picker, and renaming onto its name is refused (nothing is merged or renamed).
    await page.getByRole('button', { name: `Rename ${alpha}`, exact: true }).click()
    const edit2 = page.getByRole('textbox', { name: `New name for ${alpha}` })
    await edit2.fill(name('Off'))
    await edit2.press('Enter')
    await expect(toastWith(page, 'exists but is turned off')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    expect((await labelRow(alpha)).length).toBe(1)
    const off = await labelRow(name('Off'))
    expect(off.map((r) => r.active)).toEqual([false])
    await expect(trigger).toBeVisible()
  })

  test('merge, then Undo from the Labels page Recent changes: the restored label row shows after the refresh', async ({ page }) => {
    test.slow() // cold compile of two pages + a merge and an Undo
    const src = name('Page Src')
    const dst = name('Page Dst')
    const { find } = picker(page, LABEL)
    await gotoResilient(page, TAG_FORM)
    await find(src)
    await page.getByRole('button', { name: `Rename ${src}`, exact: true }).click()
    const edit = page.getByRole('textbox', { name: `New name for ${src}` })
    await edit.fill(dst)
    await edit.press('Enter')
    await page.getByRole('alertdialog').getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(toastWith(page, `Merged into “${dst}”`)).toBeVisible({ timeout: 15_000 })
    await expect.poll(async () => (await labelRow(src)).length).toBe(0)

    // The Labels page: the merged-away row is gone, the target is there, and the system label has no Delete / editor.
    await gotoResilient(page, LABELS_PAGE)
    // A label's row, found by its accessible name (a row is named from its content, including the name input's value).
    const rowFor = (label: string) => page.getByRole('row', { name: new RegExp(`^${esc(label)}(\\s|$)`) })
    await expect(rowFor(dst)).toHaveCount(1)
    await expect(rowFor(dst).getByRole('textbox')).toHaveValue(dst)
    await expect(rowFor(src)).toHaveCount(0)
    const sysRow = page.locator('tbody tr').filter({ hasText: systemLabel })
    await expect(sysRow).toHaveCount(1)
    await expect(sysRow.getByRole('button', { name: 'Delete' })).toHaveCount(0)
    await expect(sysRow.getByRole('textbox')).toHaveCount(0)       // the name is plain text, not an editor
    await expect(sysRow.getByRole('spinbutton')).toHaveCount(1)    // (positive control: the sort-order box is still there)
    await expect(rowFor(dst).getByRole('button', { name: 'Delete' })).toHaveCount(1)

    // Recent changes -> Undo -> confirm. The dialog closes the confirm only once the undo finished.
    await page.getByRole('button', { name: 'Recent changes', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: /Recent changes to labels/ })
    const undoBtn = dialog.getByRole('button', { name: `Undo: Merged “${src}” into “${dst}”`, exact: true })
    await undoBtn.click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(page.getByRole('alertdialog')).toBeHidden({ timeout: 15_000 })
    await expect(undoBtn).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // The page repainted: the restored label is a row again, with no reload on our side. (Proves the refresh.)
    await expect(rowFor(src)).toHaveCount(1, { timeout: 15_000 })
    await expect(rowFor(src).getByRole('textbox')).toHaveValue(src)
    await expect(rowFor(dst)).toHaveCount(1)
    await expect.poll(async () => (await labelRow(src)).length).toBe(1)
  })
})
