// e2e/expiring-files-width.spec.ts
//
// Same bug class as the supervisors-portal TabBadge (2026-10-06): a table's
// last header cell holds an sr-only label (position:absolute). Inside an
// overflow-x-auto scroller with no positioned ancestor, that label escapes the
// scroller and stretches the whole page to the table's width. Measured before
// the fix at a 390px phone window: Detachment targets 471px, Missing documents
// 438px. The fix is `relative` on each scroller.
//
// Each case first proves the bug's preconditions are on the page — the sr-only
// label is rendered and the table really is wider than its scroller — so a
// page with no table (or a table that happens to fit) can't pass vacuously.
//
// Default storage state is the admin (playwright.config.ts).

import { test, expect, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'

const BASE = '/dashboard/admin/deployment/expiring-files'

const CASES = [
  { name: 'Detachment targets', path: `${BASE}/targets`, srLabel: 'Edit' },
  // F3 made the last header a visible "Actions" cell (no sr-only label left): the case still proves the page does not widen.
  { name: 'Missing documents', path: `${BASE}?tab=missing`, srLabel: 'Actions' },
] as const

/** The scroller around the table whose header carries `srLabel`, and how far
 *  the page reaches past the window. */
async function measure(page: Page, srLabel: string) {
  return page.evaluate((label) => {
    const sr = Array.from(document.querySelectorAll('th')).find((el) => el.textContent?.trim() === label)
    const scroller = sr?.closest('div.overflow-x-auto') as HTMLElement | null
    return {
      srFound: !!sr,
      scrollerFound: !!scroller,
      tableOverflows: scroller ? scroller.scrollWidth > scroller.clientWidth : false,
      page: document.documentElement.scrollWidth - window.innerWidth,
      body: document.body.scrollWidth - window.innerWidth,
    }
  }, srLabel)
}

test.describe('Expiring files tables never widen a phone page', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  for (const { name, path, srLabel } of CASES) {
    test(`${name} fits a 390px window`, async ({ page }) => {
      await gotoResilient(page, path)
      await expect(page.locator('th', { hasText: srLabel }).first()).toBeAttached({ timeout: 20_000 })
      // The header can be on screen before the streamed rows that make the
      // table wide; wait for the precondition instead of sampling it once.
      await expect.poll(async () => (await measure(page, srLabel)).tableOverflows, {
        message: 'the table fits the window, so the escape cannot happen here',
        timeout: 10_000,
      }).toBe(true)
      const m = await measure(page, srLabel)
      expect(m.scrollerFound, 'the table is not inside an overflow-x-auto scroller').toBe(true)
      expect(m.tableOverflows, 'the table fits the window, so the escape cannot happen here').toBe(true)
      expect({ page: m.page, body: m.body }).toEqual({ page: 0, body: 0 })
    })
  }

  // The Overview tab has no sr-only table header to prove (so it is not one of the CASES above): its own claim is that the headline row,
  // the Downloads/toolbar buttons and the Due-by-month list (a vertical list on a phone, not a 130px-cell row) all fit a phone window.
  test('Overview (headline row, By detachment toolbar, Due by month) fits a 390px window', async ({ page }) => {
    await gotoResilient(page, `${BASE}?tab=overview`)
    await expect(page.getByRole('group', { name: 'Headline figures' })).toBeVisible({ timeout: 20_000 })
    // Wait for the streamed sections, not just their skeletons: the wide content is what could stretch the page.
    await expect(page.locator('#by-detachment h2').first()).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('#due-by-month h2').first()).toBeVisible({ timeout: 30_000 })
    // Due by month starts folded: open it, and wait for its calendar (the Overdue cell), so the wide list is what gets measured.
    await page.locator('#due-by-month').getByRole('button', { name: /Renewals due by month/ }).click()
    await expect(page.locator('#due-by-month').getByText('Overdue').first()).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('[data-testid^="headline-tile-"]')).toHaveCount(4, { timeout: 30_000 })
    const m = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - window.innerWidth,
      body: document.body.scrollWidth - window.innerWidth,
    }))
    expect(m, 'the Overview tab reaches past a 390px window').toEqual({ page: 0, body: 0 })
  })
})
