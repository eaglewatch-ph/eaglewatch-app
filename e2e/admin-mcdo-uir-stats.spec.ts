import { test, expect as baseExpect } from './fixtures/test'
import { settleStream } from './fixtures/nav'

// Admin "McDo UIR Stats" tabs (plan Task 13): Overview at the base path, the editable cards on /settings. A server action + a re-render against a dev server that compiles on demand.
// The CI stack is not Production, so the McDo form is unreachable from here and every switch-on is refused: that refusal is part
// of what is checked. The Microsoft host is called from the Next SERVER, which Playwright cannot stub, so the stubbed
// test-send receipt path is covered by the action tests (app/dashboard/admin/mcdo-uir-stats/__tests__/actions.test.ts) instead.
const expect = baseExpect.configure({ timeout: 20_000 })
const PAGE = '/dashboard/admin/mcdo-uir-stats'
const SETTINGS = `${PAGE}/settings`
const shot = (name: string) => `.verify/screenshots/${name}.png`

test.describe('Admin: McDo UIR Stats', () => {
  test.describe.configure({ mode: 'serial' })

  test('opens with both switches off and refuses to switch on outside Production', async ({ page }) => {
    await page.goto(PAGE)
    await expect(page.getByRole('heading', { name: 'McDo UIR Stats', level: 1 })).toBeVisible()
    await expect(page.getByText('New reports off')).toBeVisible()
    await expect(page.getByText('Backlog off')).toBeVisible()
    await expect(page.getByText('This is not the live site', { exact: false }).first()).toBeVisible()
    await page.goto(SETTINGS)
    await expect(page.getByText('New reports: off')).toBeVisible()
    await expect(page.getByText('Backlog: off')).toBeVisible()
    await expect(page.getByText('Can only be switched on from the live app.').first()).toBeVisible()
    await expect(page.getByRole('button', { name: 'Switch on…' }).first()).toBeDisabled()
  })

  test('the pace form refuses a ramp above 2 000 before it is saved', async ({ page }) => {
    await page.goto(SETTINGS)
    const ramp = page.getByLabel('Day 5 on')
    await ramp.fill('5000')
    await expect(page.getByRole('alert').filter({ hasText: 'must be a whole number from 0 to 2000' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save pace' })).toBeDisabled()
    await ramp.fill('600')
    await expect(page.getByRole('alert').filter({ hasText: 'must be a whole number from 0 to 2000' })).toHaveCount(0)
  })

  test('a test form address that is not Microsoft Forms is refused', async ({ page }) => {
    await page.goto(SETTINGS)
    const card = page.getByTestId('mcdo-form-test')
    await card.getByLabel(/test form address/i).fill('https://example.com/?id=abc')
    await card.getByRole('button', { name: 'Save address' }).click()
    await expect(page.getByText('must be a Microsoft Forms address', { exact: false })).toBeVisible()
  })

  test('the test send waits for an approved test form and the mapping editor explains what it needs', async ({ page }) => {
    await page.goto(SETTINGS)
    // The note text is unique, but while React streams the page a hidden server copy (div[hidden][id^="S:"]) briefly makes the
    // strict getByText resolve to 2 elements and throw on its first poll (#2258, #1452): wait the stream out first.
    await settleStream(page)
    await expect(page.getByText('Save a test form address, read it and approve its definition first', { exact: false })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Run test send' })).toBeDisabled()
    await expect(page.getByRole('heading', { name: /Type mapping/ })).toBeVisible()
  })

  test('the tab bar, the AI budget and the attention list are on Overview; the import slot is on Settings; alerts have their own tab', async ({ page }) => {
    await page.goto(PAGE)
    const tabs = page.getByRole('navigation', { name: 'McDo UIR Stats views' })
    await expect(tabs.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', SETTINGS)
    for (const name of ['AI budget', 'What needs attention']) {
      await expect(page.getByRole('heading', { name })).toBeVisible()
    }
    await expect(page.getByRole('link', { name: 'Fix store links' })).toHaveAttribute('href', '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile?held=1')
    await page.goto(SETTINGS)
    await expect(page.getByRole('heading', { name: 'Workbook import' })).toBeVisible()
    await page.goto(`${PAGE}/alerts`)
    await expect(page.getByRole('heading', { name: 'Alert history' })).toBeVisible()
  })

  // The unit tests mock the database and the router; this is the real page against the seeded rows (e2e/fixtures/seed-db.mjs, section 13).
  test('attention card: the real McDo store, the rows-per-page picker, an always-visible pager and the bulk bar', async ({ page }) => {
    await page.goto(`${PAGE}?list=uncertain`)
    await settleStream(page)
    const card = page.getByTestId('mcdo-attention')
    // 1. Linked only through mcdo_stores.detachment_id (guard_uirs.store_id is NULL): the real McDo store name, not "—".
    const row = card.getByRole('row').filter({ hasText: 'E2E-UIR-ATTN-1' })
    await expect(row).toContainText('E2E Attention McDo Store')
    await expect(card.getByRole('columnheader', { name: 'Sent at' })).toBeVisible()
    await expect(card.getByRole('columnheader', { name: "McDo's reply" })).toBeVisible()
    await page.goto(`${PAGE}?list=duplicates`)
    await expect(card.getByRole('row').filter({ hasText: 'E2E-UIR-ATTN-3' })).toContainText('E2E Attention McDo Store')

    // 2. The picker writes ?size= (and keeps the list); a one-page list still shows Prev / 1 / Next.
    await page.goto(`${PAGE}?list=uncertain`)
    await card.getByLabel('Rows per page').selectOption('50')
    await expect(page).toHaveURL(/[?&]size=50(&|$)/)
    await expect(page).toHaveURL(/[?&]list=uncertain(&|$)/)
    const pages = card.getByRole('navigation', { name: 'Pages' })
    await expect(pages).toBeVisible()
    await expect(pages.getByText('← Prev')).toHaveAttribute('aria-disabled', 'true')
    await expect(pages.getByText('Next →')).toHaveAttribute('aria-disabled', 'true')
    await expect(pages.getByRole('link', { name: 'Page 1' })).toHaveAttribute('aria-current', 'page')

    // 3. Select all ticks this page's rows, the bar counts them, the bulk dialog names the number; Cancel writes nothing.
    await card.getByRole('checkbox', { name: 'Select all on this page' }).check()
    const rowBoxes = card.getByRole('checkbox', { name: /^Select (?!all)/ })
    const n = await rowBoxes.count()
    expect(n).toBeGreaterThanOrEqual(2)
    for (let i = 0; i < n; i += 1) await expect(rowBoxes.nth(i)).toBeChecked()
    await expect(card.getByText(`${n} selected`)).toBeVisible()
    await card.getByTestId('mcdo-bulk-bar').getByRole('button', { name: "Not in McDo's form — send again" }).click()
    const dlg = page.getByRole('alertdialog')
    await expect(dlg.getByText(`Do this to ${n} reports?`)).toBeVisible()
    await page.screenshot({ path: shot('mcdo-attention'), fullPage: false })
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await expect(dlg).toHaveCount(0)
    await expect(card.getByText(`${n} selected`)).toBeVisible()
    await card.getByRole('button', { name: 'Clear selection' }).click()
    await expect(card.getByText(/\d+ selected/)).toHaveCount(0)
  })
})
