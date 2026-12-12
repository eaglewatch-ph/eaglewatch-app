import { test, expect as baseExpect, type Browser, type BrowserContext, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import { phtLocalToIso, addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { seedSaVisitLock, LOCK_SA_EMAIL, REVIEWER_EMAIL, EARLY_SA_NAME, LATE_SA_NAME } from './fixtures/sa-visit-lock-seed'

// Two UI changes of the SA submit follow-ups:
//
//   A. The advance-notice banner under the Visit Date on the new McDonald's / Planet Sports inspection forms. The SA's DMC on the payroll period
//      holding today is set straight through the service role: pending + submitted (red alert with "Withdraw submission" and an Open SA Payroll
//      link), back to draft (no alert), denied (no alert: the case where the sound-off banner would wrongly warn), approved (alert "has already
//      been approved", no link). The database guard stays the authority; the banner is only the heads-up.
//   B. The admin queue's "Submitted early" lens: of two pending, submitted DMCs on an ended period (one submitted before the period's last PHT
//      day, one after) only the early one is listed under ?lens=submitted_early, and its row carries the "Submitted early" flag. Never approves.
//   C. The SA's own payroll page shows the same "Submitted early" tag in its status banner for a DMC submitted before the period's last day
//      (seeded through the service role, yesterday noon PHT: never through the UI, the app refuses an early submit), and no tag once it is a draft.
//
// Fixtures: e2e/fixtures/sa-visit-lock-seed.ts (a throwaway SA login, a reviewer admin who is no super_admin, two login-less SAs). Sessions are
// minted the way global-setup does. Rows are matched by the seeded SAs' names, since other rows can exist. Needs the local stack (see e2e/README.md).

const expect = baseExpect.configure({ timeout: 20_000 })

const QUEUE = '/dashboard/reports/admin/sa-payroll'
const FORMS = [
  { name: 'McDonald\'s', path: '/dashboard/reports/securityassistant/mcdonalds/inspection/new', heading: /SA Inspection — Single Post/ },
  { name: 'Planet Sports', path: '/dashboard/reports/securityassistant/planet-sports/inspection/new', heading: /SA Inspection — Planet Sports/ },
] as const

test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset — source e2e/fixtures/test-env.sh; visit-lock / early-filter walkthrough skipped')

let seed: Awaited<ReturnType<typeof seedSaVisitLock>>
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = {
  sa: path.join(AUTH_DIR, 'sa-visit-lock-sa.json'),
  reviewer: path.join(AUTH_DIR, 'sa-visit-lock-reviewer.json'),
}

test.beforeAll(async () => {
  seed = await seedSaVisitLock()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(STATE.sa, JSON.stringify(await buildStorageState(LOCK_SA_EMAIL)))
  fs.writeFileSync(STATE.reviewer, JSON.stringify(await buildStorageState(REVIEWER_EMAIL)))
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

/** The new-inspection form, loaded (its heading is up), so an absent banner means "not rendered", not "not loaded yet". */
async function openForm(page: Page, form: (typeof FORMS)[number]) {
  await page.goto(form.path)
  await expect(page.getByRole('heading', { name: form.heading })).toBeVisible()
}

/** The banner as the SA sees it: an alert carrying the given text (the Next route announcer is also an alert, but never carries this text). */
const alertWith = (page: Page, text: string | RegExp) => page.getByRole('alert').filter({ hasText: text }).filter({ visible: true }).first()
const bannerCount = (page: Page) => page.getByTestId('visit-lock-banner').filter({ visible: true })
const payrollLink = (page: Page) => page.getByRole('link', { name: /Open SA Payroll/ }).filter({ visible: true })

test('A. the visit-date banner follows the SA\'s DMC on both inspection forms', async ({ browser, baseURL }, testInfo) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.sa)
  try {
    // pending + submitted: the SA is told to withdraw first
    await seed.setLockDmc('submitted')
    for (const form of FORMS) {
      await openForm(page, form)
      const alert = alertWith(page, /is already submitted/)
      await expect(alert, `${form.name}: submitted banner`).toBeVisible()
      await expect(alert).toContainText('Withdraw submission')
      await expect(payrollLink(page), `${form.name}: Open SA Payroll link`).toBeVisible()
      if (form.name === 'Planet Sports') {
        await testInfo.attach('visit-lock-banner-submitted', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
      }
    }

    // back to draft: nothing to warn about
    await seed.setLockDmc('draft')
    for (const form of FORMS) {
      await openForm(page, form)
      await expect(bannerCount(page), `${form.name}: draft`).toHaveCount(0)
      await expect(page.getByRole('alert').filter({ hasText: /payroll period/i })).toHaveCount(0)
    }

    // denied (sent back, even with a submitted_at left on it): the guard lets the filing through, so no banner either
    await seed.setLockDmc('denied')
    for (const form of FORMS) {
      await openForm(page, form)
      await expect(bannerCount(page), `${form.name}: denied`).toHaveCount(0)
      await expect(page.getByRole('alert').filter({ hasText: /payroll period/i })).toHaveCount(0)
    }

    // approved: refused too, but Withdraw cannot undo it, so no link to SA Payroll
    await seed.setLockDmc('approved')
    for (const form of FORMS) {
      await openForm(page, form)
      await expect(alertWith(page, /has already been approved/), `${form.name}: approved banner`).toBeVisible()
      await expect(payrollLink(page), `${form.name}: no link on approved`).toHaveCount(0)
    }
  } finally {
    await ctx.close()
  }
})

test('B. the Submitted early lens lists only the SA who submitted before the period ended', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.reviewer)
  try {
    // period= keeps the page to the seeded period, so other rows cannot push ours onto a later page
    await page.goto(`${QUEUE}?lens=submitted_early&period=${seed.endedPeriodId}`)
    await expect(page.getByRole('heading', { name: /SA Payroll/ }).first()).toBeVisible()

    const row = (name: string) => page.locator('tr').filter({ hasText: name }).filter({ visible: true })
    await expect(row(EARLY_SA_NAME)).toHaveCount(1)
    await expect(row(LATE_SA_NAME)).toHaveCount(0)
    await expect(seen(page, LATE_SA_NAME)).toBeHidden()
    // the flag on the early row (the lens button and its filter chip carry the same words, so scope to the row)
    await expect(row(EARLY_SA_NAME).getByText('Submitted early', { exact: true })).toBeVisible()

    // without the lens both are listed, and only the early row carries the flag: the filter is what narrowed the list
    await page.goto(`${QUEUE}?period=${seed.endedPeriodId}`)
    await expect(row(EARLY_SA_NAME)).toHaveCount(1)
    await expect(row(LATE_SA_NAME)).toHaveCount(1)
    await expect(row(LATE_SA_NAME).getByText('Submitted early', { exact: true })).toHaveCount(0)
    await expect(row(EARLY_SA_NAME).getByText('Submitted early', { exact: true })).toBeVisible()
  } finally {
    await ctx.close()
  }
})

test('C. the SA\'s own payroll page tags a DMC submitted before the period ended', async ({ browser, baseURL }, testInfo) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.sa)
  try {
    // yesterday noon PHT is before the window's last day whatever day today is (the window holds today)
    await seed.setLockDmc('submitted', phtLocalToIso(`${addDaysPHT(todayPHT(), -1)}T12:00`)!)
    await page.goto('/dashboard/reports/securityassistant/payroll')
    await expect(seen(page, /Submitted for approval/)).toBeVisible()
    await expect(seen(page, 'Submitted early')).toBeVisible()
    await testInfo.attach('sa-payroll-submitted-early', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
    await expect(seen(page, /later sound-offs in this period are blocked until you withdraw it/)).toBeVisible()

    // back to draft: no submit, no tag
    await seed.setLockDmc('draft')
    await page.goto('/dashboard/reports/securityassistant/payroll')
    await expect(seen(page, /Draft\./)).toBeVisible()
    await expect(page.getByText('Submitted early', { exact: true }).filter({ visible: true })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})
