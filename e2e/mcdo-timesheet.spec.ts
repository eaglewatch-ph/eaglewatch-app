import { test, expect as baseExpect, type Browser, type BrowserContext, type Page } from './fixtures/test'
import fs from 'fs'
import path from 'path'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { buildStorageState } from './fixtures/global-setup'
import { seedMcdoTimesheet, TIMESHEET_EMAILS } from './fixtures/mcdo-timesheet-seed'

// McDonald's DTR page (the timesheet), one half month of one store from open to copied, then a record that arrives late:
//   SA One accepts a rounded day, fills the silent guard's missing days, sends a two-store day up and settles a day with no End;
//   the head SA answers the two-store day; SA One marks the store checked and copies a guard's line;
//   the missing End arrives: the store reads Look again and offers no Copy until the new hours are used.
// And: a supervisor is refused; another SA gets nothing of the store by address.
//
// Fixtures: e2e/fixtures/mcdo-timesheet-seed.ts (own stores, logins and guards). Needs the local stack and its db container.

const expect = baseExpect.configure({ timeout: 20_000 })

test.describe.configure({ mode: 'serial' })
test.skip(!process.env.E2E_TEST_PASSWORD, 'E2E_TEST_PASSWORD is unset — source e2e/fixtures/test-env.sh; timesheet walkthrough skipped')

const PAGE = '/dashboard/reports/securityassistant/mcdonalds/daily-time-record'
const AUTH_DIR = path.join(__dirname, '.auth')
const stateFile = (who: keyof typeof TIMESHEET_EMAILS) => path.join(AUTH_DIR, `mcdo-timesheet-${who}.json`)

let seed: Awaited<ReturnType<typeof seedMcdoTimesheet>>

test.beforeAll(async () => {
  seed = await seedMcdoTimesheet()
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  for (const [who, email] of Object.entries(TIMESHEET_EMAILS)) {
    fs.writeFileSync(stateFile(who as keyof typeof TIMESHEET_EMAILS), JSON.stringify(await buildStorageState(email)))
  }
})
test.afterAll(async () => {
  for (const who of Object.keys(TIMESHEET_EMAILS)) fs.rmSync(stateFile(who as keyof typeof TIMESHEET_EMAILS), { force: true })
  await seed?.cleanup()
})

async function asUser(browser: Browser, baseURL: string | undefined, who: keyof typeof TIMESHEET_EMAILS): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ baseURL, storageState: stateFile(who), viewport: { width: 1440, height: 900 } })
  return { ctx, page: await ctx.newPage() }
}

/** The address of NORTH's half month; the store it names opens by itself. */
const northUrl = (extra = '') => `${PAGE}?half=${seed.half}${extra}&store=${seed.north.id}`

const storeCard = (page: Page) => page.locator('li', { has: page.getByRole('heading', { name: seed.north.name, exact: true }) }).first()
/** A day of the grid, by the guard, the date and everything the day says. */
const cell = (page: Page, guard: { name: string }, date: string, words: string) =>
  storeCard(page).getByRole('button', { name: `${guard.name}, ${formatShortDatePHT(date)}: ${words}`, exact: true })
const panel = (page: Page, guard: { name: string }, date: string) =>
  page.getByRole('dialog', { name: `${guard.name}, ${formatShortDatePHT(date)}`, exact: true })
const chip = (page: Page, status: string) => storeCard(page).getByText(status, { exact: true })
const section = (page: Page, heading: string) => storeCard(page).locator('section', { has: page.getByRole('heading', { name: heading, exact: true }) })
const copyButton = (page: Page) => storeCard(page).getByRole('button', { name: 'Copy', exact: true })

test('a half month is settled, answered, checked and copied, and a late End takes Copy away until the new hours are used', async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const { ana, ben, day, dates } = seed
  const sa = await asUser(browser, baseURL, 'saOne')
  const head = await asUser(browser, baseURL, 'head')
  try {
    const page = sa.page
    await sa.ctx.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto(northUrl())

    // The rounded day: 12.4 typed, 12 ordered.
    await storeCard(page).getByRole('button', { name: 'Accept the ordered hours for 1 day', exact: true }).click()
    await expect(cell(page, ben, day.rounded, '12 hours')).toBeVisible()

    // The silent guard: two days with nothing on record, filled with how the SA knows.
    const fill = section(page, 'Fill a guard')
    await fill.getByRole('combobox', { name: /^Guard/ }).selectOption(ben.id)
    await fill.getByRole('combobox', { name: /^How do you know/ }).selectOption('store_manager')
    await fill.getByRole('button', { name: 'Fill 2 days, 24 hours', exact: true }).click()
    await expect(fill.getByText('2 days filled.')).toBeVisible()
    await expect(cell(page, ben, day.fillOne, '12 hours, set by hand')).toBeVisible()

    // The two-store day: on record at SOUTH only, and this SA says the guard worked here.
    await cell(page, ben, day.twoStores, 'On record at another store').click()
    const twoStores = panel(page, ben, day.twoStores)
    await twoStores.getByRole('button', { name: 'This guard worked here', exact: true }).click()
    await expect(twoStores.getByText('Sent to the head SA.')).toBeVisible()
    await twoStores.getByRole('button', { name: 'Close', exact: true }).click()

    // The day with a Start and no End: 11 hours, with the reason.
    await cell(page, ana, day.half, 'No End: half of the sound-off is missing').click()
    const noEnd = panel(page, ana, day.half)
    await noEnd.getByRole('spinbutton', { name: 'Other hours' }).fill('11')
    await noEnd.getByRole('combobox', { name: /^Reason/ }).selectOption('left_early')
    await noEnd.getByRole('button', { name: 'Save hours', exact: true }).click()
    await expect(noEnd.getByText('Saved 11 hours.')).toBeVisible()
    await noEnd.getByRole('button', { name: 'Close', exact: true }).click()

    // The head SA answers: the guard worked at NORTH, 12 hours.
    await head.page.goto(northUrl(`&sa=${seed.saOne.employeeId}`))
    const waiting = section(head.page, 'Waiting for you')
    await waiting.getByRole('spinbutton', { name: 'Hours worked' }).fill('12')
    await waiting.getByRole('button', { name: 'Worked at this store', exact: true }).click()
    await expect(cell(head.page, ben, day.twoStores, '12 hours, set by hand')).toBeVisible()
    await expect(waiting).toHaveCount(0)

    // Checked, then one guard's line copied: per day the hours and two empty columns (UIR, remarks), tabs between.
    await page.reload()
    await storeCard(page).getByRole('button', { name: 'Mark checked', exact: true }).click()
    await expect(storeCard(page).getByText(`Checked by ${seed.saOne.name}`)).toBeVisible()
    await expect(chip(page, 'Checked')).toBeVisible()
    await copyButton(page).click()
    await storeCard(page).getByRole('button', { name: `Copy the line of ${ana.name}`, exact: true }).click()
    await expect(storeCard(page).getByText('1 of 2 lines copied')).toBeVisible()
    const line = dates.map((d) => `${d === day.half ? 11 : 12}\t\t`).join('\t')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(line)

    // The End arrives: the record now says 12, the checked day says 11.
    await seed.lateEnd()
    await page.reload()
    const lookAgain = cell(page, ana, day.half, 'Look again: the record changed since this day was saved. Saved as 11 hours')
    await expect(lookAgain).toBeVisible()
    await expect(chip(page, 'Look again')).toBeVisible()
    await expect(copyButton(page)).toHaveCount(0)

    await lookAgain.click()
    const late = panel(page, ana, day.half)
    await late.getByRole('button', { name: 'Use the new one', exact: true }).click()
    await expect(late.getByText('Saved the new record.')).toBeVisible()
    await late.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(cell(page, ana, day.half, '12 hours')).toBeVisible()
    await expect(chip(page, 'Checked')).toBeVisible()
    await expect(copyButton(page)).toBeVisible()
  } finally {
    await sa.ctx.close()
    await head.ctx.close()
  }
})

const exportUrl = () => `${PAGE}/export?half=${seed.half}&sa=${seed.saOne.employeeId}&store=${seed.north.id}`

test('a supervisor gets neither the page nor the export of a store by address', async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, 'supervisor')
  try {
    await page.goto(northUrl())
    await expect(page.getByText('This page is for Security Assistants.').filter({ visible: true }).first()).toBeVisible()
    const html = await page.content()
    expect(html).not.toContain(seed.north.name)
    expect(html).not.toContain(seed.ana.name)
    expect((await ctx.request.get(exportUrl())).status()).toBe(403)
  } finally {
    await ctx.close()
  }
})

test("another SA gets neither the store's name nor its guard by address", async ({ browser, baseURL }) => {
  const { ctx, page } = await asUser(browser, baseURL, 'saTwo')
  try {
    await page.goto(northUrl(`&sa=${seed.saOne.employeeId}`))
    await expect(page.getByRole('heading', { name: seed.south.name, exact: true })).toBeVisible()
    // The whole document, the data sent for the client included. Their own guard's name is in it, so an absent name means not sent.
    const html = await page.content()
    expect(html).toContain(seed.cal.name)
    expect(html).not.toContain(seed.north.name)
    expect(html).not.toContain(seed.ana.name)

    const csv = await (await ctx.request.get(exportUrl())).text()
    expect(csv).toContain(seed.cal.name)
    expect(csv).not.toContain(seed.north.name)
    expect(csv).not.toContain(seed.ana.name)
  } finally {
    await ctx.close()
  }
})
