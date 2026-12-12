// e2e/phone-layout-1509.spec.ts
//
// Four phone-layout bugs measured at 390px during the #1509 guide recapture. The unit tests pin the classes;
// this one measures the real geometry in Chromium at 390x844:
//
//   1. Manhour Audits: the sticky filter bar was ~690px tall and covered the list.
//   2. Manhour Audits: the site name on each audit card was truncated with an ellipsis.
//   3. Manpower Deviation (Manhours tab): the frozen first column was ~315 of 390px.
//   4. DAR card: the datetime-local fields clipped their AM/PM.
//   5. Manhour Audits: the first audit card started ~46px below the fold (phone header stack too tall).
//
// Data: reuses the DAR source-of-truth fixture (a DAR-enabled detachment the test supervisor covers, with a
// submitted DAR), renames its detachment to a long site name, and adds one biometric batch with five
// discrepancies of different types (so the filter bar has its type chips, the tall case). Everything is removed
// in afterAll. Serial: the tests share that one fixture.
// Shares the d7 DAR fixture with dar-source-of-truth.spec.ts, so run both with --workers=1 (see e2e/README).
//
// Run it on a server YOU started from this worktree with the e2e env sourced:
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   npx playwright test e2e/phone-layout-1509.spec.ts --project=chromium

import { test, expect } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'
import {
  DAR_SRC_DETACHMENT_ID, cleanupDarSourceFixture, darSrcAdmin, darSrcDarUrl, seedDarSourceFixture,
  type DarSrcDates,
} from './fixtures/dar-source-seed'

const VIEWPORT = { width: 390, height: 844 }
const BATCH_ID = 'e2e0ba7c-0000-4000-8000-0000000019b1'
const BATCH_FILE = 'e2e/phone-layout-1509.csv'
// Long enough to be cut off by `truncate` in the audit card's ~250px title column.
const LONG_SITE = 'E2E Phone Layout Site - Ayala Triangle Gardens Tower Two Drive-Thru Annex'
const TYPES = ['no_time_in', 'no_time_out', 'wrong_io_setting', 'tardiness_mounting', 'undertime'] as const

let dates: DarSrcDates

async function clearBatch() {
  // The batch's detachment_id is ON DELETE RESTRICT, so this must run BEFORE the fixture's seed or cleanup touches the
  // detachment (an interrupted run leaves the batch behind). Both deletes are checked: a silent failure here would
  // surface later as a confusing FK error from the fixture.
  const db = darSrcAdmin()
  const violations = await db.from('biometric_violations').delete().eq('import_batch_id', BATCH_ID)
  if (violations.error) throw new Error(`phone-layout clearBatch: violations delete failed: ${violations.error.message}`)
  const batch = await db.from('biometric_import_batches').delete().eq('id', BATCH_ID)
  if (batch.error) throw new Error(`phone-layout clearBatch: batch delete failed: ${batch.error.message}`)
}

test.describe.serial('phone layout at 390x844 (#1509 follow-up)', () => {
  test.use({ viewport: VIEWPORT })

  test.beforeAll(async () => {
    test.setTimeout(180_000)
    await clearBatch() // first: a batch left by an interrupted run blocks the seed's own cleanup (RESTRICT FK)
    dates = await seedDarSourceFixture()
    const db = darSrcAdmin()
    const guard = process.env.E2E_TEST_GUARD_ID
    const adminUser = process.env.E2E_TEST_ADMIN_USER_ID
    if (!guard || !adminUser) throw new Error('Missing E2E_TEST_GUARD_ID or E2E_TEST_ADMIN_USER_ID')

    const rename = await db.from('detachments').update({ name: LONG_SITE }).eq('id', DAR_SRC_DETACHMENT_ID)
    if (rename.error) throw new Error(`phone-layout seed: rename failed: ${rename.error.message}`)

    const batch = await db.from('biometric_import_batches').insert({
      id: BATCH_ID,
      detachment_id: DAR_SRC_DETACHMENT_ID,
      uploaded_by: adminUser,
      period_start: dates.periodStart,
      period_end: dates.periodEnd,
      file_path: BATCH_FILE,
      original_filename: 'phone-layout-1509.csv',
      row_count: TYPES.length,
      violation_count: TYPES.length,
      status: 'ready',
      dar_reconciled_at: new Date().toISOString(),
    })
    if (batch.error) throw new Error(`phone-layout seed: batch insert failed: ${batch.error.message}`)

    const violations = await db.from('biometric_violations').insert(
      TYPES.map((violation_type) => ({
        import_batch_id: BATCH_ID,
        detachment_id: DAR_SRC_DETACHMENT_ID,
        guard_id: guard,
        work_date: dates.d,
        shift: 'DS',
        violation_type,
        violation_data: {},
        status: 'pending',
      })),
    )
    if (violations.error) throw new Error(`phone-layout seed: violation insert failed: ${violations.error.message}`)
  })

  test.afterAll(async () => {
    await clearBatch()
    await cleanupDarSourceFixture()
  })

  test.describe('as the supervisor', () => {
    test.use({ storageState: 'e2e/.auth/supervisor.json' })

    test('Manhour Audits: the filter bar leaves the list on screen and the site name is not cut off', async ({ page }) => {
      await gotoResilient(page, '/dashboard/supervisors-portal/manhour-audits')
      const bar = page.getByTestId('audit-filter-bar')
      await expect(bar).toBeVisible()
      const card = page.getByTestId('audit-card-site').filter({ hasText: LONG_SITE })
      await expect(card).toBeVisible({ timeout: 20_000 })

      // 1. The bar is a short block, not the ~690px wall it was, and it no longer sticks over the list on a phone.
      const barBox = (await bar.boundingBox())!
      expect(barBox.height, 'filter bar height').toBeLessThan(VIEWPORT.height * 0.4)
      expect(await bar.evaluate((el) => getComputedStyle(el).position)).toBe('static')
      // ...and nothing covers the list: the first card starts below the bar and, centred on screen (where the old
      // ~690px sticky bar sat on top of it), the card itself is what is drawn there.
      const cardBox = (await card.boundingBox())!
      expect(cardBox.y, 'first audit card below the filter bar').toBeGreaterThanOrEqual(barBox.y + barBox.height)
      await card.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      const onTop = await card.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return hit !== null && el.contains(hit)
      })
      expect(onTop, 'nothing covers the first audit card').toBe(true)

      // The collapsed controls are really behind the toggle, and the toggle brings them back.
      const toggle = page.getByRole('button', { name: 'Filters', exact: true })
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(page.locator('#audit-type-chips')).toBeHidden()
      await toggle.click()
      await expect(page.locator('#audit-type-chips')).toBeVisible()

      // 2. The site name wraps: the full text is there and nothing is clipped.
      const clip = await card.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, text: el.textContent }))
      expect(clip.text).toBe(LONG_SITE)
      expect(clip.scroll, 'site name scrollWidth <= clientWidth').toBeLessThanOrEqual(clip.client)
      expect(await card.evaluate((el) => el.getBoundingClientRect().height), 'wrapped onto 2+ lines').toBeGreaterThan(24)
    })

    test('Manhour Audits: the first audit card starts on the first screen', async ({ page }) => {
      // The phone header stack (tab nav, title + subtitle, filter card, page padding) used to push the first card ~46px
      // below the fold at 390x844, so the list looked empty until the user scrolled.
      await gotoResilient(page, '/dashboard/supervisors-portal/manhour-audits')
      const first = page.getByTestId('audit-card').first()
      await expect(first).toBeVisible({ timeout: 20_000 })
      const top = (await first.boundingBox())!.y
      expect(top, 'first audit card top (px) is above the fold').toBeLessThan(VIEWPORT.height)
    })

    test('DAR card: Time in / Time out fit their fields', async ({ page }) => {
      await gotoResilient(page, darSrcDarUrl(dates.d))
      const main = page.locator('#main-content')
      // Open the (single) post card; each guard entry in it holds a Time in and a Time out field. The shared fixture
      // can put more than one entry on the card, so every field is checked.
      await main.locator('[id^="dar-card-"] > button').first().click()
      const inputs = main.locator('input[type="datetime-local"]')
      await expect(inputs.nth(1)).toBeVisible()
      const count = await inputs.count()
      expect(count % 2, 'Time in / Time out come in pairs').toBe(0)
      for (let i = 0; i < count; i++) {
        await inputs.nth(i).scrollIntoViewIfNeeded()
        const m = await inputs.nth(i).evaluate((el) => {
          const r = el.getBoundingClientRect()
          return { scroll: el.scrollWidth, client: el.clientWidth, right: r.right, vw: window.innerWidth }
        })
        expect(m.scroll, `datetime-local #${i} scrollWidth <= clientWidth`).toBeLessThanOrEqual(m.client)
        expect(m.right, `datetime-local #${i} inside the viewport`).toBeLessThanOrEqual(m.vw)
      }
    })
  })

  // Default storage state is the admin (playwright.config.ts).
  test('Manpower Deviation (Manhours): the frozen first column is at most half the screen', async ({ page }) => {
    await gotoResilient(page, '/dashboard/admin/manhour/manpower-deviation?type=manhours')
    // The second header row's first cell is the frozen "Detachment" header: present whether or not any rows load.
    const header = page.locator('table thead tr:nth-child(2) th.sticky').first()
    await expect(header).toBeVisible({ timeout: 30_000 })
    const widths = await page.locator('table th.sticky, table td.sticky').evaluateAll(
      (els) => els.map((el) => Math.round(el.getBoundingClientRect().width)),
    )
    expect(widths.length).toBeGreaterThan(0)
    for (const w of widths) expect(w, `sticky first-column cell width ${w}px`).toBeLessThanOrEqual(VIEWPORT.width * 0.5)
  })
})
