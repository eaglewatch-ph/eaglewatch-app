// e2e/nav-badge-signals-badge.spec.ts
//
// The Out Guards tab badge ("N need action", the Tracker tab of the Guard Movement bar) follows an employee's status
// change WITHOUT a reload: an employee flipped into the out-guard set through the service role -> the statement trigger
// appends an outGuards row -> the admin's channel receives it -> the badge reads GET /api/nav/count
// (key=outGuardsNeedAction) -> the number moves. Its only other cover is a 5-minute poll, so a move inside 20 s can
// only be the signal. The flip goes to awol_unverified: a status-only awol_unverified guard is always in Needs action.
//
// Imports the shared fixture (e2e/fixtures/test.ts, added by the streaming follow-ups PR). Runs as the default
// admin storage state. Shared-state note: other specs flip out-set statuses too, so the assertions are "the badge
// converges on the strict route count" plus "the count really moved because of this spec's flip", never an absolute.
// The Needs-action bucketing itself (overdue leave, approved returns, latest report) is unit-tested
// (app/dashboard/admin/deployment/guard-movement/tracker/bucket.test.ts); this spec proves the live wiring.
import { createClient } from '@supabase/supabase-js'
import { test, expect } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY
test.describe('out-guards badge follows status changes without a reload', () => {
  // Fail loudly, never skip: CI always provides this env, so a missing one is a broken run, and a skip would pass
  // while proving nothing.
  test.beforeAll(() => {
    const missing = Object.entries({ NEXT_PUBLIC_SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: SERVICE })
      .filter(([, v]) => !v).map(([k]) => k)
    if (missing.length) throw new Error(`missing env ${missing.join(', ')} — load the local e2e Supabase env (e2e/fixtures/test-env.sh)`)
  })

  test('flipping an employee into the out set moves the Tracker badge', async ({ page }) => {
    const service = createClient(URL!, SERVICE!, { auth: { persistSession: false } })
    // The strict count the badge itself converges on, read as the same admin (page.request shares the session).
    const dbCount = async () => {
      const res = await page.request.get('/api/nav/count?key=outGuardsNeedAction')
      expect(res.status()).toBe(200)
      const { count } = await res.json() as { count: number }
      // A body without a number would turn every comparison below into NaN noise instead of a clear failure.
      expect(Number.isInteger(count)).toBe(true)
      return count
    }

    let employeeId: string | null = null
    try {
      // The SUBSCRIBED reconcile read: the SSR count already equals the DB count, so this fetch alone could satisfy
      // the first convergence below. Wait for it explicitly, so the movement after the flip can only be a signal.
      const firstCount = page.waitForResponse(
        (r) => r.url().includes('/api/nav/count') && r.url().includes('key=outGuardsNeedAction'),
        { timeout: 20_000 },
      )
      await gotoResilient(page, '/dashboard/admin/deployment/guard-movement')
      await firstCount
      // The badge sits in the Tracker tab (labelled "Out Guards", href .../guard-movement/tracker) and is hidden at 0
      // (the seed may have nobody in Needs action, so the starting count can be 0).
      const badge = page.locator('a[href$="/guard-movement/tracker"] [aria-label*=" need action"]').first()
      const readBadge = async () => {
        const label = await badge.getAttribute('aria-label', { timeout: 1_000 }).catch(() => null)
        const n = label ? Number.parseInt(label, 10) : 0
        return Number.isNaN(n) ? 0 : n
      }
      await expect.poll(async () => (await readBadge()) - (await dbCount()), { timeout: 20_000 }).toBe(0)
      const before = await readBadge()

      // No reload from here on: this marker lives on the page's window and dies with a navigation.
      await page.evaluate(() => { (window as unknown as { __noReload: boolean }).__noReload = true })

      const ins = await service.from('employees')
        .insert({ employee_type: 'guard', status: 'on_duty', full_name: `E2E Badge Fixture ${Date.now()}` })
        .select('id').single()
      expect(ins.error).toBeNull()
      employeeId = ins.data!.id as string
      const upd = await service.from('employees').update({ status: 'awol_unverified' }).eq('id', employeeId)
      expect(upd.error).toBeNull()

      // Well inside the old 60 s poll interval: it can only be the signal.
      await expect.poll(async () => (await readBadge()) - (await dbCount()), { timeout: 20_000 }).toBe(0)
      expect(await readBadge()).toBeGreaterThan(before)

      // …and back out again.
      const flippedBadge = await readBadge()
      const back = await service.from('employees').update({ status: 'on_duty' }).eq('id', employeeId)
      expect(back.error).toBeNull()
      await expect.poll(async () => (await readBadge()) - (await dbCount()), { timeout: 20_000 }).toBe(0)
      // The transition really happened: the badge came DOWN, so a failed update cannot pass on 0 === 0.
      expect(await readBadge()).toBeLessThan(flippedBadge)

      expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true)
    } finally {
      if (employeeId) await service.from('employees').delete().eq('id', employeeId)
    }
  })
})
