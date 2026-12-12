// e2e/guard-movement/select-all-matching.spec.ts
//
// "Select all N matching" on the Guard Movement queue (bulk follow-ups): tick a page, widen the selection to every
// row the filter matches, then
//   1. Acknowledge them — a discipline-case RBTD in the set is SKIPPED with a reason, the rest are applied, and the
//      result dialog says so (the server re-derives eligibility; the client only names the filter);
//   2. Print Assignment Orders — one window, one print-batch route, N documents, ONE window.print() call.
//
// Isolation: every test owns uniquely-named guards ("E2E SelAll …") and narrows the queue to them with the page's
// ?q= name filter (the queue-keyboard spec's pattern). 12 rows per test: more than one page (10), so the banner
// that offers "Select all 12 movements matching" is on screen, and below the typed-count threshold (25).

import { test, expect, type Page } from '../fixtures/test'
import { settleStream } from '../fixtures/nav'
import {
  seedKbdGuard,
  seedMovement,
  getMovement,
  cleanupKbdFixtures,
} from '../fixtures/seed-movements'

const ROWS = 12
const guardId = (i: number) => `e2e0e3b2-0000-4000-8000-${String(i).padStart(12, '0')}`
const NAME_PREFIX = 'E2E SelAll'

async function gotoQueue(page: Page, q: string): Promise<void> {
  await page.goto(`/dashboard/admin/deployment/guard-movement?q=${encodeURIComponent(q)}`)
  const heading = page.getByRole('heading', { name: 'Guard Movement' })
  for (let attempt = 0; ; attempt++) {
    try {
      await expect(heading).toBeVisible({ timeout: 20_000 })
      // Wait until the stream is done and the rows are hydrated (a click before that is lost).
      await settleStream(page)
      await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('tr[data-row-focus]')).every((r) => Object.keys(r).some((k) => k.startsWith('__reactProps'))),
      ), { timeout: 20_000 }).toBe(true)
      return
    } catch (e) {
      if (attempt >= 2) throw e
      await page.reload()
    }
  }
}

// Tick the whole first page of the Pending section, then widen to every matching row.
async function selectAllMatching(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Select', exact: true }).click()
  await page.getByRole('checkbox', { name: /Select all pending rows/i }).first().check()
  await expect(page.getByText('10 selected')).toBeVisible()
  await page.getByRole('button', { name: new RegExp(`Select all ${ROWS} movements matching`) }).click()
  await expect(page.getByText(`All ${ROWS} movements matching`)).toBeVisible()
}

test.describe('Guard Movement: select all matching', () => {
  let guardIds: string[] = []

  async function seedRows(kinds: ('ao' | 'discipline-rbtd')[]): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < kinds.length; i++) {
      const gid = guardId(i + 1)
      const discipline = kinds[i] === 'discipline-rbtd'
      await seedKbdGuard({
        id: gid,
        name: `${NAME_PREFIX} Guard ${String(i + 1).padStart(2, '0')}`,
        code: `E2E-SELALL-${String(i + 1).padStart(3, '0')}`,
        status: discipline ? 'on_sick_leave' : 'on_duty',
      })
      guardIds.push(gid)
      ids.push(await seedMovement(
        discipline
          ? {
              guardId: gid, movementType: 'request_back_to_duty', rbtdLeaveType: 'on_sick_leave',
              rbtdLeaveStart: '2026-06-01', rbtdIsDisciplineCase: true,
              createdAt: new Date(Date.now() - i * 1000).toISOString(),
            }
          : { guardId: gid, movementType: 'assignment_order', createdAt: new Date(Date.now() - i * 1000).toISOString() },
      ))
    }
    return ids
  }

  test.beforeEach(() => { guardIds = [] })
  test.afterEach(async () => { await cleanupKbdFixtures(guardIds) })

  test('Acknowledge on a select-all skips the discipline-case RBTD and reports applied + skipped', async ({ page }) => {
    // 11 Assignment Orders + 1 discipline-case RBTD (never bulk-acknowledgeable: it needs an individual written note).
    const ids = await seedRows([...Array<'ao'>(ROWS - 1).fill('ao'), 'discipline-rbtd'])
    const rbtdId = ids[ROWS - 1]

    await gotoQueue(page, NAME_PREFIX)
    await selectAllMatching(page)

    // The bulk bar's own button: every Queue row now carries a main "Acknowledge" button too. The bar is the "N selected" status's parent.
    const bulkBar = page.getByRole('status').filter({ hasText: /selected/ }).locator('xpath=..')
    await bulkBar.getByRole('button', { name: 'Acknowledge', exact: true }).click()
    const confirm = page.getByRole('dialog')
    await expect(confirm.getByText(new RegExp(`Acknowledge ${ROWS} movements`))).toBeVisible()
    await confirm.getByRole('button', { name: 'Acknowledge', exact: true }).click()

    const result = page.getByRole('dialog').filter({ hasText: 'Bulk action complete' })
    await expect(result).toBeVisible({ timeout: 30_000 })
    await expect(result).toContainText(`Applied to ${ROWS - 1} movements`)
    await expect(result).toContainText('Skipped 1')
    await expect(result).toContainText('Discipline-case RBTDs must be acknowledged individually with a written note.')

    // The database agrees with the dialog: eleven acknowledged, the RBTD untouched.
    for (const id of ids.slice(0, ROWS - 1)) {
      await expect.poll(async () => (await getMovement(id)).review_status, { timeout: 15_000 }).toBe('acknowledged')
    }
    expect((await getMovement(rbtdId)).review_status).toBe('pending')
  })

  test('Print Assignment Orders on a select-all opens ONE window with every order and prints once', async ({ page, context }) => {
    await seedRows(Array<'ao'>(ROWS).fill('ao'))
    // window.print is a no-op in headless Chromium; stub it in every page of the context (the popup included) to count calls.
    await context.addInitScript(() => {
      ;(window as unknown as { __printCalls: number }).__printCalls = 0
      window.print = () => { (window as unknown as { __printCalls: number }).__printCalls++ }
    })

    await gotoQueue(page, NAME_PREFIX)
    await selectAllMatching(page)
    await page.getByRole('button', { name: 'Print Assignment Orders', exact: true }).click()

    // Filter mode confirms first; the window opens inside THAT click (the popup blocker needs a user gesture).
    const confirm = page.getByRole('dialog')
    await expect(confirm.getByText(new RegExp(`Print Assignment Orders ${ROWS} movements`))).toBeVisible()
    const popupPromise = context.waitForEvent('page')
    await confirm.getByRole('button', { name: 'Print Assignment Orders', exact: true }).click()
    const popup = await popupPromise

    await expect(popup).toHaveURL(/\/guard-movement\/print-batch\?filter=/)
    // The popup is a fresh streamed load: until the stream settles, the real content also sits in a hidden
    // <div hidden id="S:n"> copy, so a count can pass on it and a strict locator can see two toolbars.
    await settleStream(popup)
    await expect(popup.locator('.print-root section')).toHaveCount(ROWS, { timeout: 60_000 })
    await expect(popup.locator('.print-root')).toHaveCount(1)
    await expect(popup.locator('#main-content .toolbar')).toContainText(`${ROWS} orders`)
    // The batch prints once the images settle (capped at 10 s): wait it out, then expect exactly one call.
    await expect.poll(() => popup.evaluate(() => (window as unknown as { __printCalls: number }).__printCalls), { timeout: 20_000 }).toBe(1)
    await popup.waitForTimeout(1500)
    expect(await popup.evaluate(() => (window as unknown as { __printCalls: number }).__printCalls)).toBe(1)
    // The opener stayed where it was and shows no "popup blocked" message.
    await expect(page.getByText('The print window was blocked')).toHaveCount(0)
  })
})
