// e2e/doc201-renewed-hand-renewals.spec.ts
//
// Acceptance for "hand renewals appear in the Renewed lists" through the real PostgREST path. The three readers filter on
// the computed field `doc201_is_renewal` (a row function on employee_document_events), which no unit test exercises:
//   * Deployment > Expiring Files > Overview > "Renewed guards" (server-paginated, 10 per page by default, exact count),
//   * its CSV export (ListExportMenu > Download CSV),
//   * the supervisor portal "Newly Renewed" pill.
// The seed (fixtures/doc201-renewed-seed.ts) inserts the events directly with explicit created_at stamps, including a pair
// either side of Manila midnight, so the day rule is exercised end to end. Rows are identified by their synthetic guard names
// (E2E-RW ...), never by position or React key, and totals are `baseline + ours`, so other specs' data cannot break it.
//
// Runs on the private-stack e2e harness (CI: label run-e2e). Not runnable against the shared e2e-ci stack (stale schema).

import fs from 'node:fs'
import { test, expect as baseExpect, type Locator, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'
import {
  seedDoc201Renewed, expectedNames, expectedHandNames, RW_NAME_PREFIX, RENEWED_WINDOWS, type RenewedWindow,
} from './fixtures/doc201-renewed-seed'

// Server actions against a dev server that compiles on demand, on a shared machine.
const expect = baseExpect.configure({ timeout: 20_000 })

const OVERVIEW = '/dashboard/admin/deployment/expiring-files?tab=overview'
const PORTAL = '/dashboard/supervisors-portal/expiring-files'
const PER_PAGE = 10 // the Renewed table's default page size (DEFAULT_RENEWED_PER_PAGE)

type SeedResult = Awaited<ReturnType<typeof seedDoc201Renewed>>
type ListRow = { name: string; text: string }

const section = (page: Page) => page.locator('#renewed')
const isOurs = (name: string) => name.startsWith(RW_NAME_PREFIX)

/** The rows currently painted in the table (guard name = the bold first-cell line; text = the whole row, raw textContent). */
async function paintedRows(sec: Locator): Promise<ListRow[]> {
  return sec.locator('tbody tr').evaluateAll((trs) =>
    trs.map((tr) => ({
      name: tr.querySelector('td .font-medium')?.textContent?.trim() ?? '',
      text: tr.textContent ?? '',
    })),
  )
}

/** Wait until the section has finished loading (aria-busy flips to true the instant a window/page change is issued). */
async function settled(sec: Locator) {
  await expect(sec.locator('[aria-busy="false"]')).toHaveCount(1)
}

async function totalShown(sec: Locator): Promise<number> {
  const m = (await sec.innerText()).match(/Showing\s+\d+\s*[–-]\s*\d+\s+of\s+(\d+)/)
  if (!m) throw new Error('Renewed section shows no "Showing x–y of N" footer')
  return Number(m[1])
}

/** Page through the whole list with Next, returning each page's rows and the total the footer reported on page 1. */
async function collectPages(sec: Locator): Promise<{ pages: ListRow[][]; total: number }> {
  await settled(sec)
  const total = await totalShown(sec)
  const pages: ListRow[][] = []
  for (let n = 1; n <= 60; n++) {
    pages.push(await paintedRows(sec))
    const next = sec.getByRole('button', { name: /Next/ })
    if ((await next.count()) === 0 || (await next.isDisabled())) break
    await next.click()
    await expect(sec).toContainText(`Showing ${n * PER_PAGE + 1}`)
    await settled(sec)
  }
  return { pages, total }
}

async function selectWindow(sec: Locator, w: RenewedWindow) {
  const btn = sec.getByRole('button', { name: `${w}d`, exact: true })
  if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click()
  await expect(btn).toHaveAttribute('aria-pressed', 'true')
  await settled(sec)
}

test.describe('Renewed lists include hand renewals', () => {
  // One shared fixture (global E2E-RW sweep): never run these in parallel workers.
  test.describe.configure({ mode: 'serial' })
  let seed: SeedResult
  test.beforeAll(async () => { seed = await seedDoc201Renewed() })
  test.afterAll(async () => { await seed?.cleanup() })

  test('overview: exact total, two pages, no duplicates, by-hand badge, excluded rows absent (14 days)', async ({ page }) => {
    await gotoResilient(page, OVERVIEW)
    const sec = section(page)
    await expect(sec.getByRole('heading', { name: 'Renewed guards' })).toBeVisible()

    const want = expectedNames(seed.plan, 14)
    expect(want.size).toBe(28) // 12 renewed + 14 hand + the late Manila-midnight one + the 10-day-old one
    const { pages, total } = await collectPages(sec)

    // The exact count covers every qualifying event and nothing else (baseline = renewals that are not this fixture's).
    expect(total).toBe(seed.baseline[14] + want.size)
    expect(pages.length).toBeGreaterThanOrEqual(2)
    expect(pages[0]).toHaveLength(PER_PAGE)
    // Pages together hold exactly `total` rows: nothing skipped at a page boundary.
    expect(pages.flat()).toHaveLength(total)

    const ours = pages.flat().filter((r) => isOurs(r.name))
    const names = ours.map((r) => r.name)
    // No guard listed twice (a created_at-only order would duplicate/skip rows across the shared-timestamp import events).
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(names)).toEqual(want)

    // Excluded events never show: pre-lapse extension, same-day expiry, Added, Cleared, past->past, shortened, other kinds,
    // the second before Manila midnight, a resigned guard, and renewals older than the window.
    for (const e of seed.plan.filter((p) => p.appearsIn.length === 0 || !p.appearsIn.includes(14))) {
      expect(names, `${e.name} must not be listed in the 14-day list`).not.toContain(e.name)
    }
    expect(names).toContain(`${RW_NAME_PREFIX}Hand Midnight Late`)
    expect(names).not.toContain(`${RW_NAME_PREFIX}Excl Midnight Early`)

    // "by hand" on hand renewals, and only on them.
    const hand = expectedHandNames(seed.plan, 14)
    expect(hand.size).toBe(16)
    for (const r of ours) {
      const badge = /by hand/i.test(r.text)
      expect(badge, `${r.name}: by-hand badge`).toBe(hand.has(r.name))
    }
  })

  test('overview: the 7 and 30 day windows add and drop the edge renewals', async ({ page }) => {
    await gotoResilient(page, OVERVIEW)
    const sec = section(page)
    for (const w of RENEWED_WINDOWS.filter((x) => x !== 14)) {
      await selectWindow(sec, w)
      const want = expectedNames(seed.plan, w)
      const { pages, total } = await collectPages(sec)
      expect(total, `${w}d total`).toBe(seed.baseline[w] + want.size)
      expect(pages.flat(), `${w}d rows`).toHaveLength(total)
      const names = pages.flat().map((r) => r.name).filter(isOurs)
      expect(new Set(names).size).toBe(names.length)
      expect(new Set(names), `${w}d set`).toEqual(want)
    }
    // Spelled out: the 10-day-old hand renewal is out of 7d but in 14d/30d; the 20-day-old one only in 30d.
    expect(expectedNames(seed.plan, 7)).not.toContain(`${RW_NAME_PREFIX}Hand Ten Days`)
    expect(expectedNames(seed.plan, 14)).toContain(`${RW_NAME_PREFIX}Hand Ten Days`)
    expect(expectedNames(seed.plan, 14)).not.toContain(`${RW_NAME_PREFIX}Hand Twenty Days`)
    expect(expectedNames(seed.plan, 30)).toContain(`${RW_NAME_PREFIX}Hand Twenty Days`)
  })

  test('CSV export has the same rows as the list, with "via hand edit" on hand renewals', async ({ page }) => {
    await gotoResilient(page, OVERVIEW)
    const sec = section(page)
    await settled(sec)
    await selectWindow(sec, 14)

    await sec.getByRole('button', { name: 'Renewed guards actions' }).click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'Download CSV' }).click(),
    ])
    expect(download.suggestedFilename()).toBe('renewed-201-14d.csv')
    const file = await download.path()
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    // Hard copy / Soft copy / Promise due are appended after Source, so Source stays column 7.
    expect(lines[0]).toBe('Guard,Guard Code,Detachment,Document,Old Expiry,New Expiry,Renewed On,Source,Hard copy,Soft copy,Due date')

    // The synthetic names/detachment contain no commas or quotes, so a plain split is exact for our rows.
    const csvRows = lines.slice(1).map((l) => l.split(',')).filter((c) => isOurs(c[0] ?? ''))
    const names = csvRows.map((c) => c[0])
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(names)).toEqual(expectedNames(seed.plan, 14))

    const hand = expectedHandNames(seed.plan, 14)
    for (const c of csvRows) {
      // A free-text copy cell (e.g. "With <supervisor name>") may add commas, so "at least" the 11 header columns.
      expect(c.length, `${c[0]} columns`).toBeGreaterThanOrEqual(11)
      const source = c[7]
      if (hand.has(c[0])) expect(source, `${c[0]} source`).toBe('via hand edit')
      else expect(source, `${c[0]} source`).toBe('via import')
    }

    // The CSV row count equals the on-screen total (the CSV is the unpaginated twin of the list).
    const total = await totalShown(sec)
    expect(lines.slice(1).filter((l) => l.trim() !== '')).toHaveLength(total)
  })

  // The portal is the supervisor's: a second browser context with the supervisor storage state (the default is the admin's).
  test('supervisor portal: a hand renewal in a scoped detachment carries "by hand"; excluded events are not listed', async ({ browser, baseURL }) => {
    const ctx = await browser.newContext({ baseURL, storageState: 'e2e/.auth/supervisor.json' })
    try {
      await portalChecks(await ctx.newPage())
    } finally {
      await ctx.close()
    }
  })

  async function portalChecks(page: Page) {
    // The seeded supervisor (E2E_TEST_SUPERVISOR_ID) is linked to the fixture detachment by the seed. Without that link
    // the portal cannot be scoped to it, so fail loudly instead of passing vacuously (never skip: the integrity guard
    // forbids added skips, and a silently skipped portal check would hide a broken reader).
    expect(seed.supervisorLinked, 'E2E_TEST_SUPERVISOR_ID has no employees row: run seed-db.mjs so the supervisor can be scoped').toBe(true)

    const scoped = `${PORTAL}?det=${seed.detachmentId}&tab=renewed`
    await gotoResilient(page, scoped)
    const pill = page.getByRole('tab', { name: /Newly Renewed/ })
    await expect(pill).toHaveAttribute('aria-selected', 'true')
    // The dedicated detachment holds every fixture guard: the 30-day window lists 29 renewals (12 renewed + 14 hand + late
    // midnight + 10 and 20 days old), and none of the excluded events or the resigned guard.
    const want = expectedNames(seed.plan, 30)
    await expect(pill).toContainText(String(want.size))

    // A hand renewal: found by name through the tab's search, badge present.
    await gotoResilient(page, `${scoped}&q=${encodeURIComponent(`${RW_NAME_PREFIX}Hand 01`)}`)
    const handRow = page.getByRole('row').filter({ hasText: `${RW_NAME_PREFIX}Hand 01` })
    await expect(handRow).toHaveCount(1)
    await expect(handRow).toContainText(/by hand/i)

    // An import renewal in the same list has no hand badge; an excluded hand edit is not listed at all.
    await gotoResilient(page, `${scoped}&q=${encodeURIComponent(`${RW_NAME_PREFIX}Renewed 05`)}`)
    const importRow = page.getByRole('row').filter({ hasText: `${RW_NAME_PREFIX}Renewed 05` })
    await expect(importRow).toHaveCount(1)
    await expect(importRow).not.toContainText(/by hand/i)

    await gotoResilient(page, `${scoped}&q=${encodeURIComponent(`${RW_NAME_PREFIX}Excl`)}`)
    await expect(page.getByRole('row').filter({ hasText: `${RW_NAME_PREFIX}Excl` })).toHaveCount(0)
    await expect(page.getByRole('row').filter({ hasText: `${RW_NAME_PREFIX}Hand Midnight Late` })).toHaveCount(0)
  }
})
