// Pipeline E2E smoke: a seeded visual pass of the screens PR #1606 ("batch 3") changed, so reviewers and the owner can SEE them with
// realistic synthetic data (#1606 skipped screenshots because nothing was seeded). Runs with the rest of e2e/smoke/ against `next start`
// + the dedicated Supabase; each test asserts TEXT first, then takes one screenshot into .verify/screenshots/.
// Seeds in beforeAll (e2e/smoke/batch3-seed.ts: fixed ids + upserts, dedicated stack only, fake names).
import { test, expect, type Page } from '../fixtures/test'
import { pdfText } from '../fixtures/pdf-text'
import { sessionCookies } from './auth'
import { PLAIN_ADMIN_EMAIL, COMPLIANCE_DETACHMENT, DMC_DETACHMENT, DMC_PERIOD_CODE, DMC_AUDIT_ACTIONS, SUPERVISOR_NAME, seedBatch3, type Batch3Fixture } from './batch3-seed'

const shot = (name: string) => `.verify/screenshots/${name}.png`

let fx: Batch3Fixture

test.beforeAll(async () => {
  fx = await seedBatch3()
})

const complianceUrl = () =>
  `/dashboard/admin/reports/post-inspections?tab=compliance&det=${COMPLIANCE_DETACHMENT.id}&period=${fx.periodId}`

// The live page. React's streaming can leave a `<div hidden id="S:0">` stash copy of a boundary's content in <body> (seen on
// some loads, not all), so CSS / test-id / text locators are scoped here; role locators already skip hidden nodes.
const live = (page: Page) => page.locator('#main-content')

async function signIn(page: Page, email: string, baseURL: string) {
  await page.context().addCookies(await sessionCookies(email, baseURL))
}

test.describe('as the seeded super-admin', () => {
  test.beforeEach(async ({ page, baseURL }) => {
    await signIn(page, process.env.E2E_TEST_ADMIN_EMAIL!, baseURL!)
  })

  test('compliance scorecards show credited/required with a muted "+N extra"', async ({ page }) => {
    await page.goto(complianceUrl())
    const cards = page.getByRole('region', { name: 'Supervisor scorecards' })
    await expect(cards).toBeVisible()
    // 6 filed vs 4 required on one area-day and 2 vs 4 on the other: credited = min(6,4) + min(2,4) = 6 of 8 required, 2 filed beyond the count.
    const card = cards.locator('div.rounded-lg', { hasText: SUPERVISOR_NAME })
    await expect(card).toContainText('6/8 checks')
    await expect(card).toContainText('+2 extra')
    await expect(card).toContainText('2 area-days')
    await expect(card).toContainText('75%')
    // The "Checks filed" tile reads the same way. Its required total counts every due area-day of the period, so only credited is exact.
    const tile = live(page).locator('div.rounded-lg', { has: page.getByText('Checks filed', { exact: true }) })
    await expect(tile).toContainText(/^6\/\d+/)
    await expect(tile).toContainText('+2 extra (not scored)')
    await cards.scrollIntoViewIfNeeded()
    await page.screenshot({ path: shot('batch3-compliance-scorecards'), fullPage: true })
  })

  test('the compliance PDF prints credited/required and "+N extra" (internal record)', async ({ page }) => {
    const qs = new URLSearchParams({ detachment: COMPLIANCE_DETACHMENT.id, from: fx.window.start, to: fx.window.end, variant: 'internal' })
    const res = await page.request.get(`/dashboard/admin/reports/post-inspections/compliance/export-pdf?${qs}`)
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toContain('application/pdf')
    const text = pdfText(Buffer.from(await res.body())).replace(/\s+/g, ' ')
    expect(text).toContain(SUPERVISOR_NAME)
    expect(text).toMatch(/6\/8 checks/)      // scorecard table
    expect(text).toMatch(/\+2 extra/)        // scorecard + per-area table + Checks filed tile
    // The seeded area's own row: Area (supervisory post code, name), Shift, Days, then Checks = credited/required + the muted extra note. Raw filed/required would read 8/<n>.
    // The em dash after the code does not survive standard-font extraction, so tolerate it. Same shape as the regex in lib/dashboard/export/pdf/PostInspectionsReportPdf.test.ts.
    // Required grows with the clock (a seeded day still in progress becomes due once its shift ends), so only credited is exact.
    expect(text).toMatch(/SUP.{0,6}Test Supervision Post DS \d+ 6\/\d+ \+2 extra/)
  })

  test('Manhour Audits: the Audits/Trends nav lines up with the page content at desktop width', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })   // >= sm
    await page.goto('/dashboard/supervisors-portal/manhour-audits')
    const nav = page.getByRole('navigation').filter({ has: page.getByRole('link', { name: 'Trends' }) })
    await expect(nav).toBeVisible()
    await expect(nav.getByText('Audits', { exact: true })).toHaveAttribute('aria-current', 'page')
    const heading = page.getByRole('heading', { name: 'Manhour Audits' })
    const filterBar = live(page).getByTestId('audit-filter-bar')
    await expect(heading).toBeVisible()
    await expect(filterBar).toBeVisible()
    const [navBox, headingBox, barBox] = await Promise.all([nav.boundingBox(), heading.boundingBox(), filterBar.boundingBox()])
    // The nav is the first child of the page-width root, so its left edge IS the content edge (heading and filter card share it).
    expect(navBox!.x, 'nav left edge vs heading').toBeCloseTo(headingBox!.x, 0)
    expect(navBox!.x, 'nav left edge vs filter bar').toBeCloseTo(barBox!.x, 0)
    expect(navBox!.x, 'nav is inside the page, not flush with the window edge').toBeGreaterThan(8)
    expect(navBox!.y, 'nav sits above the heading').toBeLessThan(headingBox!.y)
    await page.screenshot({ path: shot('batch3-manhour-audits-nav'), fullPage: false })
  })
})

test('a plain admin (not the super-admin) sees the DMC audit history', async ({ page, baseURL }) => {
  await signIn(page, PLAIN_ADMIN_EMAIL, baseURL!)
  await page.goto(`/dashboard/admin/manhour/dmc/${DMC_DETACHMENT.id}/${DMC_PERIOD_CODE}`)
  await expect(live(page).getByText(DMC_DETACHMENT.name).first()).toBeVisible()
  await page.getByRole('button', { name: 'Audit log' }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByText('Audit log — DMC payroll')).toBeVisible()
  // audit_log is readable by the owner's account only; before #1606 every other admin got "No audit events".
  for (const action of DMC_AUDIT_ACTIONS) await expect(drawer.getByText(action, { exact: true })).toBeVisible()
  await expect(drawer.getByText('No audit events for this document.')).toHaveCount(0)
  await expect(drawer.getByText('test-dmc-actor@eaglewatch.test').first()).toBeVisible()
  await page.screenshot({ path: shot('batch3-dmc-audit-drawer'), fullPage: false })
})
