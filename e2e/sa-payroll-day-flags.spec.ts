import { test, expect as baseExpect, type Browser, type BrowserContext, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import { seedSaDayFlags, SA_EMAIL, SA_NAME, REVIEWER_EMAIL, VIEWER_EMAIL, SP_VISIT_START, SP_VISIT_END } from './fixtures/sa-day-flags-seed'

// SA payroll DAY FLAGS (A2 day reviews PR 2, spec section 8 case 5): an admin flags a day with a note; the SA sees the notice in their
// inbox and the flag on their own grid (day-header dot + the note); the admin clears it and it disappears for the SA. The same day page
// shows the DATED SP inspection's typed visit line and the "Print A2 form" link, which serves a PDF to the reviewer.
// A view-only admin (may VIEW reports-admin, never edit) sees no flag controls: nothing at all on an unflagged day, the note read-only on a flagged one.
// Serial walk: a0. visit line + A2 print link -> a1. view-only admin, no flag -> a. admin flags (day page + admin grid dot) -> a2. view-only admin, flagged
//   -> b. SA sees notice + flag -> c. admin clears -> gone from the day page, the admin grid and the SA grid.
// Needs the PR 1 admin day page (/dashboard/reports/admin/sa-payroll/<dmc>/day/<date>).

const expect = baseExpect.configure({ timeout: 20_000 })
test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset - source e2e/fixtures/test-env.sh; day-flags walkthrough skipped')

const NOTE = 'e2e: please check the missing End of duty on this day'
const NOTICE_TITLE = 'A day on your payroll was flagged'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
let seed: Awaited<ReturnType<typeof seedSaDayFlags>>
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = { sa: path.join(AUTH_DIR, 'sa-flags-sa.json'), reviewer: path.join(AUTH_DIR, 'sa-flags-reviewer.json'), viewer: path.join(AUTH_DIR, 'sa-flags-viewer.json') }
const dmcPath = () => `/dashboard/reports/admin/sa-payroll/${seed.dmcId}`
const dayPath = () => `/dashboard/reports/admin/sa-payroll/${seed.dmcId}/day/${seed.workDate}`
const payrollPath = () => `/dashboard/reports/securityassistant/payroll?period=${seed.periodId}`
/** '2026-11-01' -> 'Nov 1' (the day line's short date), spelled out here so the assertion does not reuse the page's own formatter. */
const shortDay = (ymd: string) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}`
/** '09:15' -> '09:15 AM', '13:05' -> '01:05 PM' (the page's 12-hour PHT time, two-digit hour). */
const clock12 = (hhmm: string) => {
  const h = Number(hhmm.slice(0, 2))
  return `${String(h % 12 === 0 ? 12 : h % 12).padStart(2, '0')}:${hhmm.slice(3, 5)} ${h < 12 ? 'AM' : 'PM'}`
}
/** The visit line, whole-line and case-insensitive (the machine's ICU decides "AM" vs "am"); the exact times and day are kept. */
const visitLine = (start: string, end: string, ymd: string) => {
  const text = `Visit ${clock12(start)} ${shortDay(ymd)} → ${clock12(end)}`
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
}

test.beforeAll(async () => {
  seed = await seedSaDayFlags()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(STATE.sa, JSON.stringify(await buildStorageState(SA_EMAIL)))
  fs.writeFileSync(STATE.reviewer, JSON.stringify(await buildStorageState(REVIEWER_EMAIL)))
  fs.writeFileSync(STATE.viewer, JSON.stringify(await buildStorageState(VIEWER_EMAIL)))
})
test.afterAll(async () => {
  for (const f of Object.values(STATE)) fs.rmSync(f, { force: true })
  await seed?.cleanup()
})

async function asUser(browser: Browser, baseURL: string | undefined, stateFile: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ baseURL, storageState: stateFile, viewport: { width: 1400, height: 900 } })
  return { ctx, page: await ctx.newPage() }
}
/** First VISIBLE match: the streamed page can leave a hidden second copy of a server-rendered subtree in the DOM (see e2e/README). */
const seen = (page: Page, text: string | RegExp) => page.getByText(text).filter({ visible: true }).first()
/** The admin DMC grid's day-header cell for the flagged work date (found by its day link) and the flag dot inside it. */
const adminGridHead = (page: Page) => page.locator('th').filter({ has: page.locator(`a[href$="/day/${seed.workDate}"]`) }).filter({ visible: true }).first()
const adminGridDot = (page: Page) => adminGridHead(page).getByRole('img', { name: `Flagged by an admin: ${NOTE}` })
/** The SA grid's day-header cell for the flagged work date (the th carries id day-<date>) and its dot (short label: the note is listed above the grid). */
const saGridHead = (page: Page) => page.locator(`th#day-${seed.workDate}`).filter({ visible: true }).first()
const saGridDot = (page: Page) => saGridHead(page).getByRole('img', { name: 'Flagged by an admin', exact: true })
async function openSaPayroll(page: Page) {
  await page.goto(payrollPath())
  await expect(page.getByRole('heading', { name: /SA Payroll/ })).toBeVisible()
  await expect(seen(page, SA_NAME)).toBeVisible()
}

test('a0. the day page shows the dated SP visit line with its typed times, and the A2 print link serves a PDF', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.reviewer)
  try {
    await page.goto(dayPath())
    // The typed span (not the later submit time): "Visit <start> <day> -> <end>", same day so no second date.
    const span = page.getByTestId('inspection-span').filter({ visible: true }).first()
    await expect(span).toBeVisible()
    await expect(span).toHaveText(visitLine(SP_VISIT_START, SP_VISIT_END, seed.workDate))
    await expect(page.getByText('Logged by submit time')).toHaveCount(0)

    // The print link: right href, and a request through the reviewer's session returns the PDF (no viewer is opened).
    const link = page.getByRole('link', { name: 'Print A2 form' }).filter({ visible: true }).first()
    await expect(link).toBeVisible()
    const href = `/dashboard/reports/admin/sa-payroll/${seed.dmcId}/day/${seed.workDate}/print`
    await expect(link).toHaveAttribute('href', href)
    const res = await page.request.get(href)
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toContain('application/pdf')
    expect((await res.body()).subarray(0, 5).toString('latin1')).toBe('%PDF-')
  } finally {
    await ctx.close()
  }
})

test('a1. a view-only admin sees no flag section at all on an unflagged day', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.viewer)
  try {
    await page.goto(dayPath())
    // The page itself loads for them (the visit line is there), so the empty result below is not a redirect or an error page.
    await expect(page.getByTestId('inspection-span').filter({ visible: true }).first()).toBeVisible()
    await expect(page.getByTestId('day-flag-panel')).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Flag this day' })).toHaveCount(0)
    await expect(page.getByLabel(/Note for the SA/)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Flag this day' })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

test('a. an admin flags a day with a note; the day page shows the open flag and no second form', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.reviewer)
  try {
    await page.goto(dayPath())
    const panel = page.getByTestId('day-flag-panel').filter({ visible: true }).first()
    await expect(panel).toBeVisible()
    await panel.getByLabel(/Note for the SA/).fill(NOTE)
    await panel.getByRole('button', { name: 'Flag this day' }).click()
    await expect(panel.getByText(NOTE)).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Clear flag' })).toBeVisible()
    await expect(panel.getByLabel(/Note for the SA/)).toHaveCount(0)
    await page.reload()                                                    // read back from the database, not local state
    await expect(page.getByTestId('day-flag-panel').filter({ visible: true }).first().getByText(NOTE)).toBeVisible()
    // The admin DMC grid shows the dot on the flagged day's column header, with the note in its label.
    await page.goto(dmcPath())
    await expect(adminGridDot(page)).toBeVisible()
  } finally {
    await ctx.close()
  }
})

test('a2. a view-only admin sees the open flag read-only: the note, no form and no Clear button', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.viewer)
  try {
    await page.goto(dayPath())
    const panel = page.getByTestId('day-flag-panel').filter({ visible: true }).first()
    await expect(panel).toBeVisible()
    await expect(panel.getByText(NOTE)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Clear flag' })).toHaveCount(0)
    await expect(page.getByLabel(/Note for the SA/)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Flag this day' })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

test('b. the SA sees the flag and its note on their own grid, and the notice in their inbox', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.sa)
  try {
    await openSaPayroll(page)
    await expect(seen(page, /An admin flagged a day on this payroll/)).toBeVisible()
    await expect(seen(page, NOTE)).toBeVisible()
    // The dot sits on the flagged day's column header (short label: the note is listed once, in the box above the grid).
    await expect(saGridDot(page)).toBeVisible()
    await page.locator('a[href="/dashboard/notifications"]').filter({ visible: true }).first().click()
    await expect(page).toHaveURL(/\/dashboard\/notifications/)
    await expect(seen(page, NOTICE_TITLE)).toBeVisible()
    // The body of the notice we sent: which day, which payroll, and the admin's note.
    await expect(seen(page, new RegExp(`An admin flagged ${shortDay(seed.workDate)}, \\d{4} on your .+ payroll: ${NOTE}`))).toBeVisible()
  } finally {
    await ctx.close()
  }
})

test('c. clearing the flag removes it from the day page and from the SA grid', async ({ browser, baseURL }) => {
  const reviewer = await asUser(browser, baseURL, STATE.reviewer)
  try {
    await reviewer.page.goto(dayPath())
    const panel = reviewer.page.getByTestId('day-flag-panel').filter({ visible: true }).first()
    await panel.getByRole('button', { name: 'Clear flag' }).click()
    await expect(panel.getByLabel(/Note for the SA/)).toBeVisible()          // back to the empty form
    await expect(panel.getByText(NOTE)).toHaveCount(0)
    // Read back from the database, not the panel's own state: the day page and the admin grid, reloaded.
    await reviewer.page.reload()
    const reloaded = reviewer.page.getByTestId('day-flag-panel').filter({ visible: true }).first()
    await expect(reloaded.getByLabel(/Note for the SA/)).toBeVisible()
    await expect(reviewer.page.getByText(NOTE)).toHaveCount(0)
    await reviewer.page.goto(dmcPath())
    await expect(adminGridHead(reviewer.page)).toBeVisible()                 // the grid has rendered, so the 0 below is not an empty page
    await expect(adminGridDot(reviewer.page)).toHaveCount(0)
    await expect(reviewer.page.getByRole('img', { name: /Flagged by an admin/ })).toHaveCount(0)
  } finally {
    await reviewer.ctx.close()
  }
  const sa = await asUser(browser, baseURL, STATE.sa)
  try {
    await openSaPayroll(sa.page)
    await expect(saGridHead(sa.page)).toBeVisible()                          // the grid has rendered, so the 0s below are not an empty page
    await expect(sa.page.getByText(NOTE)).toHaveCount(0)
    await expect(sa.page.getByRole('img', { name: /Flagged by an admin/ })).toHaveCount(0)
  } finally {
    await sa.ctx.close()
  }
})
