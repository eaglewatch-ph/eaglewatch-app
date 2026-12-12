// e2e/detachments-table-width.spec.ts
//
// PR #1564 widened the Detachments table to tableMinWidth 1420px (base 1080 +
// Client ID/Group 216 + Phone 124). A table that wide must stay inside its own
// horizontal scroller: the PAGE may never be wider than the window, and the
// new Client ID column must still be reachable by scrolling that scroller.
//
// The scroller is the div[aria-busy] StatusSection wraps each table in
// (`overflow-x-auto` on phones, `md:overflow-auto` on desktop). Below md the
// table only shows in Table view, which is persisted per user under
// `queue-view:detachments`, so the phone case seeds that key before load.
//
// Each case proves its own preconditions (the table really is wider than its
// scroller), so a page whose table happens to fit cannot pass vacuously.
//
// Default storage state is the admin (playwright.config.ts).

import { test, expect, type Locator, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'

const PATH = '/dashboard/admin/clients/detachments'

const WINDOWS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
] as const

/** How far the document reaches past the window. */
async function pageOverflow(page: Page) {
  return page.evaluate(() => ({
    page: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth,
  }))
}

for (const { name, width, height } of WINDOWS) {
  test.describe(`Detachments table at a ${width}px ${name} window`, () => {
    test.use({ viewport: { width, height } })

    test('stays inside its own scroller and keeps Client ID reachable', async ({ page }) => {
      // Phones default to the Cards view, which hides the table.
      await page.addInitScript(() => {
        try { localStorage.setItem('queue-view:detachments', 'table') } catch { /* ignore */ }
      })
      await gotoResilient(page, PATH)

      const header: Locator = page.getByRole('columnheader', { name: /Client ID/ }).first()
      await expect(header).toBeAttached({ timeout: 20_000 })
      const scroller = header.locator('xpath=ancestor::div[@aria-busy][1]')
      await expect(scroller).toHaveCount(1)

      // Wait for the precondition (the 1420px table outgrowing the scroller)
      // instead of sampling it once, then measure.
      await expect
        .poll(() => scroller.evaluate((el) => el.scrollWidth > el.clientWidth), {
          message: 'the table fits its scroller, so nothing is being tested',
          timeout: 10_000,
        })
        .toBe(true)

      const box = await scroller.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }))
      expect(box.scrollWidth).toBeGreaterThan(box.clientWidth)
      expect(box.clientWidth, 'the scroller is wider than the window').toBeLessThanOrEqual(width)

      const o = await pageOverflow(page)
      expect(o.page, 'the page is wider than the window').toBeLessThanOrEqual(1)
      expect(o.body, 'the body is wider than the window').toBeLessThanOrEqual(1)

      // Client ID reachable: scroll the scroller to it, then it is visible and
      // sits inside the scroller's own box.
      await header.scrollIntoViewIfNeeded()
      await expect(header).toBeVisible()
      const inside = await header.evaluate((th) => {
        const s = th.closest('div[aria-busy]') as HTMLElement
        const t = th.getBoundingClientRect()
        const r = s.getBoundingClientRect()
        return { left: t.left - r.left, right: r.right - t.right }
      })
      expect(inside.left, 'Client ID header is clipped on the left').toBeGreaterThanOrEqual(-1)
      expect(inside.right, 'Client ID header is clipped on the right').toBeGreaterThanOrEqual(-1)

      // Scrolling to the far end must not move the page either.
      await scroller.evaluate((el) => { el.scrollLeft = el.scrollWidth })
      const after = await pageOverflow(page)
      expect(after.page).toBeLessThanOrEqual(1)
      expect(after.body).toBeLessThanOrEqual(1)
    })
  })
}
