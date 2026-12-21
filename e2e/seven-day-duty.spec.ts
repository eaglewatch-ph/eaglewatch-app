import { test, expect as baseExpect, type Browser, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { buildStorageState } from './fixtures/global-setup'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { seedSevenDay, SA_EMAIL, ADMIN1_EMAIL, ADMIN2_EMAIL, SA_NAME, ADMIN2_NAME, GUARD_NAME, GUARD_CODE } from './fixtures/seven-day-seed'

// 7th-day duty approval, the whole walk on the McDonald's tab: the SA justifies a pending day-7 -> an admin returns it with a note -> the SA
// resubmits -> a DIFFERENT admin approves it (a confirm dialog) -> Copy puts the exact report text on the clipboard.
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

async function open(browser: Browser, state: string): Promise<Page> {
  const ctx = await browser.newContext({ storageState: state, permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await ctx.newPage()
  await page.goto(`${TAB}?case=${seed.dutyId}`)
  return page
}
const section = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const SHOWN = (page: Page) => page.getByText('Shown from a link')

test('the SA justifies the pending day', async ({ browser }) => {
  const page = await open(browser, STATE.sa)
  await SHOWN(page).waitFor()
  await page.getByRole('button', { name: 'Justify' }).first().click()
  const dlg = page.getByRole('dialog')
  await dlg.getByRole('radio', { name: 'Emergency' }).click()
  await dlg.getByLabel('Reason', { exact: true }).fill(FIRST_REASON)
  await dlg.getByRole('button', { name: 'Submit' }).click()
  await expect(dlg).toBeHidden()
  await expect(section(page, 'For approval').getByText(GUARD_NAME).first()).toBeVisible()
  await page.context().close()
})

test('an admin returns it with a note', async ({ browser }) => {
  const page = await open(browser, STATE.admin1)
  await page.getByRole('button', { name: 'Return' }).first().click()
  const dlg = page.getByRole('dialog')
  await dlg.getByLabel(/Note/).fill(RETURN_NOTE)
  await dlg.getByRole('button', { name: 'Return' }).click()
  await expect(dlg).toBeHidden()
  await expect(section(page, 'Returned').getByText(`Returned: ${RETURN_NOTE}`).first()).toBeVisible()
  await page.context().close()
})

test('the SA sees the note and resubmits', async ({ browser }) => {
  const page = await open(browser, STATE.sa)
  await expect(section(page, 'Returned').getByText(`Returned: ${RETURN_NOTE}`).first()).toBeVisible()
  await page.getByRole('button', { name: 'Justify' }).first().click()
  const dlg = page.getByRole('dialog')
  await expect(dlg.getByTestId('return-note')).toContainText(RETURN_NOTE)
  await dlg.getByLabel('Reason', { exact: true }).fill(SECOND_REASON)
  await dlg.getByRole('button', { name: 'Submit' }).click()
  await expect(dlg).toBeHidden()
  await expect(section(page, 'For approval').getByText(GUARD_NAME).first()).toBeVisible()
  await page.context().close()
})

test('a different admin approves, and Copy gives the exact report text', async ({ browser }) => {
  const page = await open(browser, STATE.admin2)
  await page.getByRole('button', { name: 'Approve' }).first().click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Approve' }).click()
  await expect(section(page, 'Approved').getByText(GUARD_NAME).first()).toBeVisible()
  // The row is painted "Approved" from the action's result before the revalidated page (the one that carries the approver's name) arrives, and a Copy in that window has no
  // decision to read: "Status: Approved by an approver —". Copy again until the text holds the approver, then check every line exactly.
  const copyText = async () => {
    await section(page, 'Approved').getByRole('button', { name: 'Copy' }).first().click()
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
