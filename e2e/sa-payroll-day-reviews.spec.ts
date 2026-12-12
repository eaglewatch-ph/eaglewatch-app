import { test, expect as baseExpect, type Browser, type BrowserContext, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import {
  seedSaDayReviews, SA_NAME, SA_EMAIL, ADMIN_A_EMAIL, ADMIN_B_EMAIL, OWN_ADMIN_EMAIL, ADMIN_B_NAME,
} from './fixtures/sa-day-reviews-seed'

// SA payroll DAY REVIEWS (spec §8 cases 1-4): an approver must tick every day of the period HIMSELF before Approve works.
//
// The walk (serial; each step builds on the last; run order a, b2(i), b, b2(ii), c, d, f, e):
//   a.      the SA submits the DMC;
//   b2 (i)  Approve is ENABLED in the browser, the approver's ticks are removed UNDERNEATH the page (service role, no reload) and the real
//           button is clicked: the SERVER refuses ("Review every day first") and the DMC stays pending. The disabled button is only a
//           mirror, so this is the step that goes red when the server day gate is removed;
//   b       (case 2) a second admin ticks every day: that unlocks Approve for HIM only - admin A still sees 0 of N and a locked Approve;
//   b2 (ii) the same stale-page approve while only ANOTHER admin's ticks remain: B's ticks never count;
//   c       (case 1) admin A ticks day pages (Next unreviewed day), then "Mark all remaining days reviewed";
//   d       (case 3) a finding is edited after the tick: the day goes stale, Approve locks until Re-tick;
//   f       (case 4) the SA's own admin login sees no review bar, no counter, no Approve - and the DMC is still pending (BEFORE e);
//   e       admin A approves; the day page is read-only afterwards.
//
// Fixtures: e2e/fixtures/sa-day-reviews-seed.ts (a throwaway SA with two completed duties and one inspection, admins A / B / own; no super_admin).
// Sessions are minted the way global-setup does. Needs the local stack (see e2e/README.md).

const expect = baseExpect.configure({ timeout: 20_000 })

test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset — source e2e/fixtures/test-env.sh; day-reviews walkthrough skipped')

let seed: Awaited<ReturnType<typeof seedSaDayReviews>>
let total = 0
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = {
  sa: path.join(AUTH_DIR, 'sa-dayrev-sa.json'),
  a: path.join(AUTH_DIR, 'sa-dayrev-a.json'),
  b: path.join(AUTH_DIR, 'sa-dayrev-b.json'),
  own: path.join(AUTH_DIR, 'sa-dayrev-own.json'),
}
const payrollPath = () => `/dashboard/reports/securityassistant/payroll?period=${seed.periodId}`

test.beforeAll(async () => {
  seed = await seedSaDayReviews()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(STATE.sa, JSON.stringify(await buildStorageState(SA_EMAIL)))
  fs.writeFileSync(STATE.a, JSON.stringify(await buildStorageState(ADMIN_A_EMAIL)))
  fs.writeFileSync(STATE.b, JSON.stringify(await buildStorageState(ADMIN_B_EMAIL)))
  fs.writeFileSync(STATE.own, JSON.stringify(await buildStorageState(OWN_ADMIN_EMAIL)))
})
test.afterAll(async () => {
  for (const f of Object.values(STATE)) fs.rmSync(f, { force: true })
  await seed?.cleanup()
})

async function asUser(browser: Browser, baseURL: string | undefined, stateFile: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ baseURL, storageState: stateFile, viewport: { width: 1400, height: 900 } })
  return { ctx, page: await ctx.newPage() }
}

/** First VISIBLE match: the streamed page can leave a hidden second copy of a server-rendered subtree in the DOM (see e2e/README), which breaks strict mode. */
const seen = (page: Page, text: string | RegExp) => page.getByText(text).filter({ visible: true }).first()
const counter = (page: Page) => page.getByText(/^\d+ of \d+ days reviewed by you$/).filter({ visible: true }).first()
const approveBtn = (page: Page) => page.getByRole('button', { name: 'Approve', exact: true })
const daysText = (n: number) => `${n} of ${total} days reviewed by you`

/** The admin's detail page for the DMC, loaded and showing the SA's name (and, for a reviewer, the counter that proves the day-review section rendered). */
async function openDetail(page: Page, withCounter = true) {
  await page.goto(seed.dmcPath())
  await expect(page.getByRole('heading', { name: new RegExp(SA_NAME) })).toBeVisible()
  if (withCounter) await expect(counter(page)).toBeVisible()
}

/** "Mark all remaining days reviewed" -> confirm -> every day ticked. */
async function tickAllRemaining(page: Page) {
  // Mark all sits at the end of a collapsed "Review the N remaining days" disclosure: open it first (first VISIBLE match, see `seen`).
  await page.getByText(/^Review the \d+ remaining days?$/).filter({ visible: true }).first().click()
  await page.getByRole('button', { name: 'Mark all remaining days reviewed' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Mark reviewed', exact: true }).click()
  await expect(counter(page)).toHaveText(daysText(total))
  await expect(approveBtn(page)).toBeEnabled()
}

/**
 * The server must refuse an approve that arrives without the approver's ticks, even when the button was enabled. The page is rendered fully
 * ticked and Approve ENABLED, the approver's ticks are then removed UNDERNEATH it (service role, NO reload, so the client still believes every
 * day is ticked), and the REAL button is clicked - no attribute surgery. The assertions: the action request occurred, the server's refusal
 * copy shows, and the DMC (read with the service role, never from the page) is still pending.
 */
async function approveWithStaleUi(page: Page, removeTicks: () => Promise<void>) {
  await expect(counter(page)).toHaveText(daysText(total))              // precondition: the UI is fully ticked...
  const btn = approveBtn(page)
  await expect(btn).toBeEnabled()                                      // ...and Approve is ENABLED (a real click)
  await removeTicks()                                                  // fixture op, service role; NO page.reload()
  const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined)
  await btn.click()
  const resp = await sent
  expect(resp.status()).toBe(200)                                      // the action request OCCURRED (a mutation that removes the click path cannot pass)
  await expect(seen(page, new RegExp(`Review every day first: ${total} not reviewed`))).toBeVisible()   // the server's refusal copy
  expect(await seed.dmcStatus()).toBe('pending')                       // fixture read (service role), never what the page shows
}

test('a. the SA submits the DMC', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.sa)
  try {
    await page.goto(payrollPath())
    await expect(page.getByRole('heading', { name: /SA Payroll/ })).toBeVisible()
    await expect(seen(page, SA_NAME)).toBeVisible()
    await page.getByRole('button', { name: 'Submit for approval' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click()
    await expect(seen(page, /Submitted for approval/)).toBeVisible()
    await page.reload()
    await expect(seen(page, /Awaiting admin review/)).toBeVisible()      // read back from the database: the waiting state
  } finally {
    await ctx.close()
  }
  await seed.loadDmcId()
  expect(await seed.dmcStatus()).toBe('pending')
})

test('b2(i). a forbidden Approve from an ENABLED button reaches the server and is refused (no remaining ticks)', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.a)
  try {
    await openDetail(page)
    const m = (await counter(page).innerText()).match(/^(\d+) of (\d+) days/)
    total = Number(m?.[2])
    expect(total).toBeGreaterThanOrEqual(13)                           // read from the page: a real period is 13-16 days
    expect(total).toBe(seed.total)
    await expect(counter(page)).toHaveText(daysText(0))
    await tickAllRemaining(page)
    await approveWithStaleUi(page, () => seed.removeTicks('A'))        // A is left with zero ticks
  } finally {
    await ctx.close()
  }
})

test('b. (case 2) a second admin\'s ticks do not unlock Approve for the first', async ({ browser, baseURL }) => {
  const b = await asUser(browser, baseURL, STATE.b)
  try {
    await openDetail(b.page)
    await expect(counter(b.page)).toHaveText(daysText(0))
    await expect(approveBtn(b.page)).toBeDisabled()
    await expect(seen(b.page, `Review ${total} more days to approve`)).toBeVisible()
    await tickAllRemaining(b.page)                                     // counter N of N, Approve enabled FOR B
  } finally {
    await b.ctx.close()
  }

  const a = await asUser(browser, baseURL, STATE.a)
  try {
    await openDetail(a.page)
    await expect(counter(a.page)).toHaveText(daysText(0))              // B's ticks are not A's
    await expect(approveBtn(a.page)).toBeDisabled()
    await expect(seen(a.page, `Review ${total} more days to approve`)).toBeVisible()
    await a.page.goto(seed.dayPath(seed.firstDay))
    await expect(seen(a.page, `Also reviewed by ${ADMIN_B_NAME}`)).toBeVisible()
    await expect(a.page.getByRole('button', { name: 'Mark day reviewed' })).toBeVisible()   // still A's to tick
  } finally {
    await a.ctx.close()
  }
})

test('b2(ii). a forbidden Approve is refused when only ANOTHER admin\'s ticks remain', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.a)
  try {
    await openDetail(page)
    await expect(counter(page)).toHaveText(daysText(0))
    await tickAllRemaining(page)
    await approveWithStaleUi(page, () => seed.removeTicks('A'))        // B's rows stay; the SAME refusal must appear: B's ticks do not count
  } finally {
    await ctx.close()
  }
})

test('c. (case 1) tick through the day pages, then "mark all remaining"', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.a)
  try {
    await page.goto(seed.dayPath(seed.firstDay))
    await expect(page.getByRole('heading', { name: new RegExp(SA_NAME) })).toBeVisible()
    await expect(seen(page, 'e2e: initial finding')).toBeVisible()     // the visit card shows the inspection's finding
    await page.getByRole('button', { name: 'Mark day reviewed' }).click()
    await expect(seen(page, /^Reviewed by you/)).toBeVisible()
    await page.getByRole('link', { name: /Next unreviewed day/ }).click()
    await expect(page).toHaveURL(new RegExp(`/day/${seed.secondDay}$`))
    expect(seed.secondDay).not.toBe(seed.firstDay)
    await page.getByRole('button', { name: 'Mark day reviewed' }).click()
    await expect(seen(page, /^Reviewed by you/)).toBeVisible()

    await openDetail(page)
    await expect(counter(page)).toHaveText(daysText(2))
    await tickAllRemaining(page)                                       // counter N of N; NOT approved yet (case 3 first)
  } finally {
    await ctx.close()
  }
})

test('d. (case 3) editing a finding after ticking makes the day stale and blocks Approve until Re-tick', async ({ browser, baseURL }) => {
  await seed.editFinding('e2e: edited after the tick')
  const { ctx, page } = await asUser(browser, baseURL, STATE.a)
  try {
    await openDetail(page)
    await expect(seen(page, 'Reviewed by me')).toBeVisible()
    const stale = page.getByRole('link', { name: /^Changed since you ticked/ })
    await expect(stale).toHaveCount(1)
    await expect(stale).toHaveAttribute('href', new RegExp(`/day/${seed.firstDay}$`))
    await expect(counter(page)).toHaveText(daysText(total - 1))
    await expect(approveBtn(page)).toBeDisabled()
    await expect(seen(page, 'Review 1 more day to approve')).toBeVisible()

    await page.goto(seed.dayPath(seed.firstDay))
    await expect(seen(page, 'e2e: edited after the tick')).toBeVisible()
    await expect(seen(page, /Changed since you ticked/)).toBeVisible()
    await page.getByRole('button', { name: 'Re-tick' }).click()
    await expect(seen(page, /^Reviewed by you/)).toBeVisible()

    await openDetail(page)
    await expect(counter(page)).toHaveText(daysText(total))
    await expect(approveBtn(page)).toBeEnabled()
  } finally {
    await ctx.close()
  }
})

test('f. (case 4) the SA\'s own admin login sees no review controls, and the DMC stays pending', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.own)
  try {
    await page.goto(seed.dayPath(seed.firstDay))
    await expect(page.getByRole('heading', { name: new RegExp(SA_NAME) })).toBeVisible()          // anchor: a rendered page proves the absences below
    await expect(page.getByRole('region', { name: 'Day review' })).toHaveCount(0)                 // no review bar at all
    await expect(page.getByRole('button', { name: /Mark day reviewed|Re-tick|Undo/ })).toHaveCount(0)

    await openDetail(page, false)
    await expect(seen(page, /Only an admin with SA payroll edit access can approve/)).toBeVisible()   // the rendered panel, own-DMC variant
    await expect(page.getByRole('button', { name: 'Mark all remaining days reviewed' })).toHaveCount(0)
    await expect(seen(page, 'Reviewed by me')).toHaveCount(0)
    await expect(counter(page)).toHaveCount(0)
    await expect(approveBtn(page)).toHaveCount(0)
  } finally {
    await ctx.close()
  }
  expect(await seed.dmcStatus()).toBe('pending')
})

test('e. (case 1, end) approve; the day page is read-only afterwards', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.a)
  try {
    await openDetail(page)
    await expect(counter(page)).toHaveText(daysText(total))
    await approveBtn(page).click()
    await expect(seen(page, 'Approved.')).toBeVisible()
    expect(await seed.dmcStatus()).toBe('approved')

    await page.reload()
    await expect(page.getByRole('heading', { name: new RegExp(SA_NAME) })).toBeVisible()
    await expect(seen(page, 'Approved.')).toBeVisible()
    await expect(approveBtn(page)).toHaveCount(0)
    await expect(counter(page)).toHaveCount(0)                         // nothing left to tick on an approved DMC

    await page.goto(seed.dayPath(seed.firstDay))
    await expect(seen(page, `Also reviewed by ${ADMIN_B_NAME}`)).toBeVisible()
    await expect(page.getByRole('button', { name: /Mark day reviewed|Re-tick|Undo/ })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})
