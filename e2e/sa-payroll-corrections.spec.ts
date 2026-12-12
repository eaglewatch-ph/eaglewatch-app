import { test, expect as baseExpect } from './fixtures/test'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import { seedSaCorrections, CORRECTOR_EMAIL, VIEW_ONLY_EMAIL, SA_NAME } from './fixtures/sa-corrections-seed'

// SA payroll corrections (PR 4a): Fix an open duty from the sound-off page, the Trash flow, the Corrections page and Revert.
//
// The walk (serial; each step builds on the last):
//   1. a NON-super-admin admin with reports-admin edit opens the sound-off page of an orphan Start (3 days old, no submitted
//      period), Fix -> Trash -> Preview shows "1 -> 0" -> Apply; the browser LANDS on the Corrections page (no 404 flash, no
//      notFound / digest error in the console); the correction is listed with "In Trash" and a Revert button;
//   2. a VIEW-ONLY admin (reports-admin write restricted) sees the same row on the Corrections page but no buttons;
//   3. the corrector reverts with a reason; the row reads Reverted and the sound-off page renders again (the row is back);
//   4. the view-only admin opens the restored sound-off page: no Fix button, and no Revert anywhere.
//
// Fixtures: e2e/fixtures/sa-corrections-seed.ts (two throwaway ADMIN logins, neither a super_admin; one throwaway SA with one
// orphan Start; one `materials:reports-admin:write` restriction). Sessions are minted the way global-setup does.
// The seed creates the SA payroll period (batch 2) the Start sits in, so no migration-seeded period is needed. Needs the local stack (see e2e/README.md).

const expect = baseExpect.configure({ timeout: 20_000 })
const CORRECTIONS = '/dashboard/reports/admin/sa-payroll/corrections'

test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset — source e2e/fixtures/test-env.sh; corrections walkthrough skipped')

let seed: Awaited<ReturnType<typeof seedSaCorrections>>
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = { corrector: path.join(AUTH_DIR, 'sa-corrections-corrector.json'), viewer: path.join(AUTH_DIR, 'sa-corrections-viewer.json') }
const detailPath = () => `/dashboard/reports/securityassistant/soundoff/${seed.soundoffId}`

test.beforeAll(async () => {
  seed = await seedSaCorrections()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(STATE.corrector, JSON.stringify(await buildStorageState(CORRECTOR_EMAIL)))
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

// The row for this SA's correction on the Corrections page (history items are <li id="correction-…">).
const correctionRow = (page: Page) => page.locator('li[id^="correction-"]').filter({ hasText: 'Moved to Trash' }).first()

test('1. the corrector trashes the open Start and lands on the Corrections page', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.corrector)
  const problems: string[] = []
  const notFoundResponses: string[] = []
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  try {
    await page.goto(detailPath())
    await expect(page.getByRole('heading', { name: 'Start of Duty' })).toBeVisible()
    await page.getByRole('button', { name: 'Fix' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('radio', { name: /Trash/ }).check()
    await dialog.getByLabel(/Reason/).fill('e2e: duplicate start')
    await dialog.getByRole('button', { name: /Preview effect/ }).click()
    await expect(dialog.getByRole('status', { name: 'Effect of this fix' })).toContainText(/1 → 0 open duties/)

    // from here on, any answer for the sound-off page itself must NOT be a 404 (it is never revalidated for a Trash fix)
    page.on('response', (r) => { if (r.url().includes(detailPath()) && r.status() === 404) notFoundResponses.push(r.url()) })
    await dialog.getByRole('button', { name: /Apply fix/ }).click()

    await expect(page).toHaveURL(new RegExp(`${CORRECTIONS}\\?sa=${seed.saId}&soundoff=${seed.soundoffId}`))
    const row = correctionRow(page)
    await expect(row).toBeVisible()
    await expect(row).toContainText('In Trash')
    await expect(row).toContainText('e2e: duplicate start')
    await expect(row.getByRole('button', { name: 'Revert', exact: true })).toBeVisible()
    await expect(page.getByText('This page could not be found')).toHaveCount(0)
    expect(notFoundResponses).toEqual([])
    expect(problems.filter((p) => /notFound|NEXT_NOT_FOUND|digest/i.test(p))).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('2. a view-only admin sees the correction but has no buttons', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.viewer)
  try {
    await page.goto(`${CORRECTIONS}?sa=${seed.saId}`)
    await expect(page.getByRole('heading', { name: 'SA Payroll Corrections' })).toBeVisible()
    const row = correctionRow(page)
    await expect(row).toBeVisible()
    await expect(row).toContainText('In Trash')
    await expect(row).toContainText(SA_NAME)
    await expect(page.getByRole('button', { name: 'Revert', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Cancel request' })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

test('3. the corrector reverts it: the row is Reverted and the sound-off page renders again', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.corrector)
  try {
    await page.goto(`${CORRECTIONS}?sa=${seed.saId}&soundoff=${seed.soundoffId}`)
    const row = correctionRow(page)
    await row.getByRole('button', { name: 'Revert', exact: true }).click()
    await row.getByLabel('Reason for reverting').fill('e2e: it was not a duplicate')
    await row.getByRole('button', { name: 'Confirm revert' }).click()
    await expect(row.getByText('Reverted', { exact: true })).toBeVisible()
    await expect(row).toContainText('e2e: it was not a duplicate')
    await expect(row.getByRole('button', { name: 'Revert', exact: true })).toHaveCount(0)

    await page.goto(detailPath())
    await expect(page.getByRole('heading', { name: 'Start of Duty' })).toBeVisible()    // the row is back (no 404)
    await expect(page.getByRole('heading', { name: 'Corrections' })).toBeVisible()      // its history block
    await expect(page.getByRole('button', { name: 'Fix' })).toBeVisible()               // an open duty again
  } finally {
    await ctx.close()
  }
})

test('4. the view-only admin opens the restored sound-off page: no Fix, no Revert', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, STATE.viewer)
  try {
    await page.goto(detailPath())
    await expect(page.getByRole('heading', { name: 'Start of Duty' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Fix' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Revert', exact: true })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})
