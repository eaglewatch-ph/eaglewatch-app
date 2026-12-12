import { test, expect as baseExpect, type Browser, type BrowserContext, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import { seedSaCorrectionRequests, SA_EMAIL, SA_NAME, REVIEWER_EMAIL, VIEW_ONLY_EMAIL } from './fixtures/sa-correction-requests-seed'

// SA payroll correction REQUESTS (PR 4b): the Security Assistant asks, a reviewer decides.
//
// The walk (serial; each step builds on the last):
//   a. the SA, with one open duty (a Start with no End), sends "Request a correction" (add the End) -> the line reads "waiting for
//      review"; after a reload it still does; Submit is still refused;
//   b. a NON-super-admin admin with reports-admin edit opens Corrections: the card names the SA, the fix and the effect
//      ("1 -> 0 open duties"); Approve -> the SA's payroll shows the duty closed (no incomplete-duty callout, no Submit warning) and the
//      SA's inbox lists "Correction approved";
//   c. a second open duty: the SA asks, the reviewer Rejects with a note -> the SA sees "Declined <date>: <note>" and can ask again;
//   e. a VIEW-ONLY admin sees the new waiting card but no Approve / Reject;
//   d. the SA cancels that waiting request -> the reviewer's card is gone after a reload.
//
// Fixtures: e2e/fixtures/sa-correction-requests-seed.ts (one throwaway SA login with an orphan Start, a reviewer admin and a view-only
// admin; neither admin is a super_admin). Sessions are minted the way global-setup does. Needs the local stack (see e2e/README.md).

const expect = baseExpect.configure({ timeout: 20_000 })

const CORRECTIONS = '/dashboard/reports/admin/sa-payroll/corrections'
const REASON_ADD_END = 'e2e: I forgot to file my End'
const REASON_TRASH = 'e2e: this Start was filed by mistake'
// the per-duty control in the incomplete-duty callout / refusal panel (the grid's red day marker carries its own, day-named, button)
const REQUEST_BTN = /^Request a correction — Start with no End/
const REJECT_NOTE = 'e2e: please ask your supervisor to confirm the shift first'

test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset — source e2e/fixtures/test-env.sh; correction-requests walkthrough skipped')

let seed: Awaited<ReturnType<typeof seedSaCorrectionRequests>>
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = {
  sa: path.join(AUTH_DIR, 'sa-requests-sa.json'),
  reviewer: path.join(AUTH_DIR, 'sa-requests-reviewer.json'),
  viewer: path.join(AUTH_DIR, 'sa-requests-viewer.json'),
}
const payrollPath = () => `/dashboard/reports/securityassistant/payroll?period=${seed.periodId}`
const correctionsPath = () => `${CORRECTIONS}?sa=${seed.saId}`

test.beforeAll(async () => {
  seed = await seedSaCorrectionRequests()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(STATE.sa, JSON.stringify(await buildStorageState(SA_EMAIL)))
  fs.writeFileSync(STATE.reviewer, JSON.stringify(await buildStorageState(REVIEWER_EMAIL)))
  fs.writeFileSync(STATE.viewer, JSON.stringify(await buildStorageState(VIEW_ONLY_EMAIL)))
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

/** The SA's payroll page for the seeded period, loaded and showing the SA's name. */
async function openPayroll(page: Page) {
  await page.goto(payrollPath())
  await expect(page.getByRole('heading', { name: /SA Payroll/ })).toBeVisible()
  await expect(seen(page, SA_NAME)).toBeVisible()
}

/** The SA sends a request from the open-duty callout: pick the fix (`fix` names its radio), give a reason, send. */
async function sendRequest(page: Page, fix: RegExp, reason: string) {
  await page.getByRole('button', { name: REQUEST_BTN }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('radio', { name: fix }).check()
  await dialog.getByLabel(/Reason/).fill(reason)
  await dialog.getByRole('button', { name: 'Send request' }).click()
  await expect(dialog).toBeHidden()
}

/** The waiting card for a request on the reviewer's Corrections page, found by the reason the SA gave. The streamed page can leave a hidden second copy of the list in the DOM (see e2e/README), so only the visible card counts. */
const card = (page: Page, reason: string) => page.locator('li[id^="correction-"]').filter({ hasText: reason }).filter({ visible: true })

test('a. the SA requests a correction: the line waits, survives a reload, and Submit is still refused', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.sa)
  try {
    await openPayroll(page)
    await expect(seen(page, /1 incomplete duty\./)).toBeVisible()
    await sendRequest(page, /I forgot to file my End/, REASON_ADD_END)
    const waiting = seen(page, /Correction requested .* — waiting for review/)
    await expect(waiting).toBeVisible()
    await expect(page.getByRole('button', { name: /^Cancel request/ })).toBeVisible()

    await page.reload()
    await expect(seen(page, SA_NAME)).toBeVisible()
    await expect(waiting).toBeVisible()                                      // read back from the database, not local state
    await expect(page.getByRole('button', { name: REQUEST_BTN })).toHaveCount(0)

    // a request does not change the payroll: Submit is refused until the reviewer acts
    await page.getByRole('button', { name: 'Submit for approval' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click()
    await expect(seen(page, /Submit refused — 1 incomplete duty\./)).toBeVisible()
    await expect(waiting).toBeVisible()
  } finally {
    await ctx.close()
  }
})

test('b. a reviewer approves from the card; the SA sees the duty closed, Submit available and a "Correction approved" notification', async ({ browser, baseURL }) => {
  const reviewer = await asUser(browser, baseURL, STATE.reviewer)
  try {
    await reviewer.page.goto(correctionsPath())
    await expect(reviewer.page.getByRole('heading', { name: 'SA Payroll Corrections' })).toBeVisible()
    const c = card(reviewer.page, REASON_ADD_END)
    await expect(c).toBeVisible()
    await expect(c).toContainText(SA_NAME)
    await expect(c.getByTestId('request-line')).toContainText('Add an End')
    await expect(c.getByTestId('request-effect')).toContainText(/1 → 0 open duties/)
    await c.getByRole('button', { name: /^Approve/ }).click()
    await c.getByRole('button', { name: 'Approve and apply' }).click()
    // Deciding the LAST waiting card refreshes the lists and the Requested section (with its 'Decision saved' notice) unmounts, so the
    // outcome is read from the Applied list: the same request, now an applied correction with no buttons left on it.
    const applied = card(reviewer.page, REASON_ADD_END).filter({ hasText: 'End added' })
    await expect(applied).toBeVisible()
    await expect(applied.getByRole('button', { name: /^(Approve|Reject)/ })).toHaveCount(0)
    await expect(reviewer.page.getByRole('button', { name: /^Approve/ })).toHaveCount(0)
  } finally {
    await reviewer.ctx.close()
  }

  const sa = await asUser(browser, baseURL, STATE.sa)
  try {
    await openPayroll(sa.page)
    // anchor first: the Submit control is part of the same render that carries the incomplete-duty hint, so its presence proves the absences below
    // are read from a rendered payroll, not an empty page
    await expect(sa.page.getByRole('button', { name: 'Submit for approval' })).toBeVisible()
    await expect(seen(sa.page, /incomplete dut/)).toHaveCount(0)               // the callout, the hint and the grid warning are gone
    await expect(seen(sa.page, /Submit will be refused/)).toHaveCount(0)       // Submit is enabled while blocked too: the blocked state is the red hint, and it is gone
    await expect(sa.page.getByRole('button', { name: REQUEST_BTN })).toHaveCount(0)

    // the SA's notifications. Deviation from the plan ("the SA's bell shows Correction approved"): which bell the SA shell renders (the
    // portal header bell vs a nav link) is not asserted here, so this opens the inbox page through the link to /dashboard/notifications.
    await sa.page.locator('a[href="/dashboard/notifications"]').filter({ visible: true }).first().click()
    await expect(sa.page).toHaveURL(/\/dashboard\/notifications/)
    await expect(seen(sa.page, 'Correction approved')).toBeVisible()
  } finally {
    await sa.ctx.close()
  }
})

test('c. a rejection carries its note to the SA, who can ask again', async ({ browser, baseURL }) => {
  await seed.addOrphanStart()
  const sa = await asUser(browser, baseURL, STATE.sa)
  try {
    await openPayroll(sa.page)
    await expect(seen(sa.page, /1 incomplete duty\./)).toBeVisible()
    await sendRequest(sa.page, /This Start was filed by mistake/, REASON_TRASH)
    await expect(seen(sa.page, /waiting for review/)).toBeVisible()
  } finally {
    await sa.ctx.close()
  }

  const reviewer = await asUser(browser, baseURL, STATE.reviewer)
  try {
    await reviewer.page.goto(correctionsPath())
    const c = card(reviewer.page, REASON_TRASH)
    await expect(c).toBeVisible()
    await expect(c.getByTestId('request-line')).toContainText('Move to Trash')
    await c.getByRole('button', { name: /^Reject/ }).click()
    await c.getByLabel(/Why is this being rejected/).fill(REJECT_NOTE)
    await c.getByRole('button', { name: 'Send rejection' }).click()
    // The open reject form hides the Approve / Reject buttons and echoes the typed note into the card's text, so neither proves the decision
    // was saved: wait for the reject form to go (the card is removed locally only once the action succeeded), then re-read the page from the database.
    await expect(reviewer.page.getByLabel(/Why is this being rejected/)).toHaveCount(0)   // not the 'Send rejection' button: its label turns to 'Sending…' while the action runs
    await reviewer.page.reload()
    await expect(reviewer.page.getByRole('heading', { name: 'SA Payroll Corrections' })).toBeVisible()
    const rejected = card(reviewer.page, REASON_TRASH).filter({ hasText: REJECT_NOTE })   // the Rejected list carries the note
    await expect(rejected).toBeVisible()
    await expect(reviewer.page.getByRole('button', { name: /^(Approve|Reject)/ })).toHaveCount(0)
  } finally {
    await reviewer.ctx.close()
  }

  const sa2 = await asUser(browser, baseURL, STATE.sa)
  try {
    await openPayroll(sa2.page)
    await expect(seen(sa2.page, new RegExp(`^Declined.*: ${REJECT_NOTE}`))).toBeVisible()
    await expect(seen(sa2.page, /1 incomplete duty\./)).toBeVisible()          // a rejection fixes nothing
    // ask again (the control is back next to the declined note)
    await sendRequest(sa2.page, /I forgot to file my End/, 'e2e: second try, I forgot to file my End')
    await expect(seen(sa2.page, /waiting for review/)).toBeVisible()
  } finally {
    await sa2.ctx.close()
  }
})

test('e. a view-only admin sees the waiting card and its effect but no Approve / Reject', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.viewer)
  try {
    await page.goto(correctionsPath())
    await expect(page.getByRole('heading', { name: 'SA Payroll Corrections' })).toBeVisible()
    const c = card(page, 'e2e: second try')
    await expect(c).toBeVisible()
    await expect(c).toContainText(SA_NAME)
    await expect(c.getByTestId('request-line')).toContainText('Add an End')
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Reject/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

test('d. the SA cancels the waiting request and the reviewer\'s card disappears', async ({ browser, baseURL }) => {
  const sa = await asUser(browser, baseURL, STATE.sa)
  try {
    await openPayroll(sa.page)
    await sa.page.getByRole('button', { name: /^Cancel request/ }).click()
    await sa.page.getByRole('alertdialog').getByRole('button', { name: 'Yes, cancel it' }).click()
    await expect(seen(sa.page, /waiting for review/)).toHaveCount(0)
    await expect(sa.page.getByRole('button', { name: REQUEST_BTN })).toBeVisible()   // free to ask again
  } finally {
    await sa.ctx.close()
  }

  const reviewer = await asUser(browser, baseURL, STATE.reviewer)
  try {
    await reviewer.page.goto(correctionsPath())
    await expect(reviewer.page.getByRole('heading', { name: 'SA Payroll Corrections' })).toBeVisible()
    // positive state first: a withdrawn request moves into the closed "Withdrawn or cancelled (N)" disclosure, whose summary stays visible,
    // so the absence below is read from a rendered list and not from a page that has not loaded it yet
    await expect(reviewer.page.getByText('Withdrawn or cancelled (1)').filter({ visible: true }).first()).toBeVisible()
    await expect(card(reviewer.page, REASON_TRASH).filter({ hasText: REJECT_NOTE })).toBeVisible()   // step c's rejection is still listed
    await expect(card(reviewer.page, 'e2e: second try')).toHaveCount(0)                              // collapsed <details> content is not visible
    await expect(reviewer.page.getByRole('button', { name: /^Approve/ })).toHaveCount(0)
  } finally {
    await reviewer.ctx.close()
  }
})
