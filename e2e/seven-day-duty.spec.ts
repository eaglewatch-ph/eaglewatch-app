import { test, expect as baseExpect, type Browser, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { seedSevenDay, BULK_GUARDS, SA_EMAIL, ADMIN1_EMAIL, ADMIN2_EMAIL, SA_NAME, ADMIN2_NAME, GUARD_NAME, GUARD_CODE } from './fixtures/seven-day-seed'

// 7th-day duty approval, the whole walk on the McDonald's tab: the SA gives the reason of a pending day-7 from its link -> an admin returns it
// with a note -> the SA fixes it -> a DIFFERENT admin approves it (a confirm dialog) -> Copy puts the exact report text on the clipboard. Then
// the SA gives one reason for two guards at once from the to-do list.
// Serial: each step starts from what the previous one left. Synthetic world only (e2e/fixtures/seven-day-seed.ts).

const expect = baseExpect.configure({ timeout: 20_000 })
test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset - source e2e/fixtures/test-env.sh; seven-day walkthrough skipped')

const FIRST_REASON = 'Reliever did not report and no other guard was free.'
const RETURN_NOTE = 'Name the reliever and who was called.'
const SECOND_REASON = 'Reliever Santos did not report; two other guards were called and could not come.'
const TAB = '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty'
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = { sa: path.join(AUTH_DIR, 'seven-sa.json'), admin1: path.join(AUTH_DIR, 'seven-admin1.json'), admin2: path.join(AUTH_DIR, 'seven-admin2.json') }
let seed: Awaited<ReturnType<typeof seedSevenDay>>

test.beforeAll(async () => {
  seed = await seedSevenDay()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(STATE.sa, JSON.stringify(await buildStorageState(SA_EMAIL)))
  fs.writeFileSync(STATE.admin1, JSON.stringify(await buildStorageState(ADMIN1_EMAIL)))
  fs.writeFileSync(STATE.admin2, JSON.stringify(await buildStorageState(ADMIN2_EMAIL)))
})
test.afterAll(() => {
  for (const f of Object.values(STATE)) fs.rmSync(f, { force: true })
})

/** The walk reads the laptop layout (the Filed list is a table there), so it names it rather than leaning on the device headers. */
async function laptopContext(browser: Browser, options: Parameters<Browser['newContext']>[0]) {
  const ctx = await browser.newContext(options)
  await ctx.addCookies([{ name: 'ew_layout', value: 'laptop', url: test.info().project.use.baseURL! }])
  return ctx
}

async function open(browser: Browser, state: string): Promise<Page> {
  const ctx = await laptopContext(browser, { storageState: state, permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await ctx.newPage()
  await page.goto(`${TAB}?case=${seed.dutyId}`)
  return page
}
const banner = (page: Page) => page.getByRole('status').filter({ hasText: 'Shown from a link' })
/** Return and Copy are in the row's "Action ···" menu, which is drawn outside the banner: open it there, choose on the page. */
async function fromRowMenu(page: Page, item: string) {
  await banner(page).getByRole('button', { name: /^Action ··· for / }).click()
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

test('the SA gives the reason of the pending day', async ({ browser }) => {
  const page = await open(browser, STATE.sa)
  await banner(page).getByRole('button', { name: 'Give a reason', exact: true }).click()
  const dlg = page.getByRole('dialog')
  await dlg.getByRole('radio', { name: 'Emergency' }).click()
  await dlg.getByRole('textbox').fill(FIRST_REASON)
  await dlg.getByRole('button', { name: 'Send' }).click()
  await expect(dlg).toBeHidden()
  await expect(banner(page).getByText('For approval', { exact: true })).toBeVisible()
  await page.context().close()
})

test('an admin returns it with a note', async ({ browser }) => {
  const page = await open(browser, STATE.admin1)
  await fromRowMenu(page, 'Return')
  const dlg = page.getByRole('dialog')
  await dlg.getByLabel(/Note/).fill(RETURN_NOTE)
  await dlg.getByRole('button', { name: 'Return' }).click()
  await expect(dlg).toBeHidden()
  await expect(banner(page).getByText(`Returned: ${RETURN_NOTE}`)).toBeVisible()
  await page.context().close()
})

test('the SA sees the note and fixes the reason', async ({ browser }) => {
  const page = await open(browser, STATE.sa)
  await expect(banner(page).getByText(`Returned: ${RETURN_NOTE}`)).toBeVisible()
  await banner(page).getByRole('button', { name: 'Fix the reason' }).click()
  const dlg = page.getByRole('dialog')
  await expect(dlg.getByTestId('return-note')).toContainText(RETURN_NOTE)
  await dlg.getByRole('textbox').fill(SECOND_REASON)
  await dlg.getByRole('button', { name: 'Send' }).click()
  await expect(dlg).toBeHidden()
  await expect(banner(page).getByText('For approval', { exact: true })).toBeVisible()
  await page.context().close()
})

test('a different admin approves, and Copy gives the exact report text', async ({ browser }) => {
  const page = await open(browser, STATE.admin2)
  await banner(page).getByRole('button', { name: 'Approve', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Approve' }).click()
  await expect(banner(page).getByText('Approved', { exact: true })).toBeVisible()
  // The row is painted "Approved" from the action's result before the revalidated page (the one that carries the approver's name) arrives, and a Copy in that window has no
  // decision to read: "Status: Approved by an approver —". Copy again until the text holds the approver, then check every line exactly.
  const copyText = async () => {
    await fromRowMenu(page, 'Copy')
    return page.evaluate(() => navigator.clipboard.readText())
  }
  await expect.poll(copyText).toContain(`Status: Approved by ${ADMIN2_NAME} `)
  const text = await copyText()
  const d = (ymd: string) => formatShortDatePHT(ymd, { year: true })
  const lines = text.split('\n')
  expect(lines.slice(0, 5)).toEqual([
    '7TH-DAY DUTY REPORT',
    `Guard: ${GUARD_NAME} (${GUARD_CODE})`,
    `Detachment: ${seed.detachmentName}`,
    `Straight duty: ${d(seed.streakStart)} to ${d(seed.workDate)} (7 days; 7th day: ${d(seed.workDate)}, DS)`,
    `SA: ${SA_NAME}`,
  ])
  expect(lines[5]).toBe(`Reason: Emergency — ${SECOND_REASON}`)
  expect(lines[6]).toMatch(new RegExp(`^Status: Approved by ${ADMIN2_NAME} `))
  expect(lines[7]).toBe(`Link: ${new URL(page.url()).origin}${TAB}?case=${seed.dutyId}`)
  await page.context().close()
})

test('the SA gives one reason for two guards at once', async ({ browser }) => {
  const ctx = await laptopContext(browser, { storageState: STATE.sa })
  const page = await ctx.newPage()
  await page.goto(TAB)
  for (const g of BULK_GUARDS) await page.getByRole('checkbox', { name: `Tick ${g.name}` }).click()
  await page.getByRole('button', { name: 'Give a reason for 2 guards' }).click()
  const dlg = page.getByRole('dialog')
  await expect(dlg.getByRole('heading', { name: 'Reason for 2 guards' })).toBeVisible()
  await dlg.getByRole('radio', { name: 'Client request' }).click()
  await dlg.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByText('Sent for approval: 2 guards.')).toBeVisible()
  await page.getByRole('button', { name: /^Filed/ }).click()
  for (const g of BULK_GUARDS) {
    // the database keeps earlier runs' rows under the same name, and their dates can overlap: only this run's streak
    const row = page.locator(`[id^="seven-day-${g.id}-${seed.streakStart}-"]`)
    await expect(row.getByText('Client request')).toBeVisible()
    await expect(row.getByText('For approval', { exact: true })).toBeVisible()
  }
  await ctx.close()
})
