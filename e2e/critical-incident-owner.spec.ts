// e2e/critical-incident-owner.spec.ts
// ci-case-hygiene: the Incidents page shows an Owner column and an admin can
// assign a case; the incident page shows the owner. Seeds one incident with the
// service-role client (fixed id under the free e2e0a405 prefix) and removes it.
// Uses the default admin storage state from playwright.config.ts.
//
// Corrections applied over the plan's draft (docs/superpowers/plans/2026-09-04-ci-case-hygiene.md
// lines 1655-1735), verified against the applied migration
// (supabase/migrations/20260904100000_ci_case_hygiene.sql):
//
//  - ci_guard_ownership()'s INSERT branch returns immediately when
//    auth.uid() is null (line ~117-119), which is the case for the
//    service-role client this file's beforeAll uses — so it does NOT default
//    assigned_to on our seeded row. The one-time backfill in the same
//    migration (section 6) only touched rows that existed when the migration
//    was applied, before this spec ever runs — it does not reach a row
//    inserted afterwards. The seeded incident is genuinely Unowned.
//  - The Incidents page toggles between a <table> and a card list via
//    useTableView('ewIncidentView') (lib/use-table-view.ts), which starts at
//    'table' on every SSR/first-client render and only switches to 'cards'
//    on a ≤767px viewport with no saved preference — Chromium's default
//    viewport never triggers that, so only the table is ever in the DOM
//    here. Still scoped to `table tbody tr` + `.first()` defensively, in
//    case that default ever changes.
//  - The picker only lists admin/sa profiles (ci_assignable_users()), so
//    E2E_TEST_SUPERVISOR_ID (roles: ['supervisor']) never appears in it —
//    select the admin explicitly rather than relying on a `.catch()`
//    fallback. Self-assigning the admin is a valid picker path and (by
//    design) skips notifyNewOwner's write, since userId === actorId.
//  - Tests are wrapped in test.describe.serial: the second test depends on
//    the first having observed the pre-assignment state, and this file's
//    config runs with fullyParallel: true (workers are pinned to 1 only in
//    CI) — serial keeps that order guaranteed everywhere.
import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

const CI_ID = 'e2e0a405-0000-4000-8000-0000000000c1'
const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID!
const GUARD_EMPLOYEE_ID = process.env.E2E_TEST_GUARD_ID!   // any employees row satisfies the sa_id FK
const DETACHMENT_ID = process.env.E2E_TEST_DETACHMENT_ID!
const BASE = '/dashboard/reports/securityassistant/critical-incident'

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

test.describe.serial('Critical incident owner', () => {
  test.beforeAll(async () => {
    const sb = admin()
    await sb.from('sa_critical_incidents').delete().eq('id', CI_ID)
    const { error } = await sb.from('sa_critical_incidents').insert({
      id: CI_ID, sa_id: GUARD_EMPLOYEE_ID, submitted_by: ADMIN_USER_ID, detachment_id: DETACHMENT_ID,
      risk_category: 'red', incident_type: 'Managers Theft', incident_date: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      criticality_rating: 8, agency_rating: 2, guard_rating: 5, time_spent_mins: 60, cctv_requested: true,
    })
    if (error) throw new Error(`seed failed: ${error.message}`)
  })
  test.afterAll(async () => { await admin().from('sa_critical_incidents').delete().eq('id', CI_ID) })

  test('owner column shows Unowned for a service-role-seeded case', async ({ page }) => {
    const { data } = await admin().from('sa_critical_incidents').select('assigned_to, cctv_requested_at').eq('id', CI_ID).single()
    expect(data?.cctv_requested_at).not.toBeNull()          // ci_stamp_cctv_steps stamped on insert
    // The seed inserted with the service role (auth.uid() is null), so
    // ci_guard_ownership's INSERT branch returns immediately without
    // defaulting assigned_to — the column stays null and the page must say
    // Unowned. See the file header for why the one-time backfill doesn't
    // reach this row either.
    expect(data?.assigned_to).toBeNull()
    await page.goto(BASE)
    const row = page.locator('table tbody tr', { has: page.getByText('Managers Theft') }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('Unowned').first()).toBeVisible()
  })

  test('an admin assigns the case and the owner shows on the incident page', async ({ page }) => {
    await page.goto(`${BASE}/${CI_ID}`)
    await page.getByRole('button', { name: 'Assign…' }).click()
    // The supervisor fixture (E2E_TEST_SUPERVISOR_ID) is not in the picker —
    // ci_assignable_users() returns only admin/sa profiles — so assign the
    // admin, a self-assign that is a valid picker path (see file header).
    await page.getByLabel('Owner').selectOption(ADMIN_USER_ID)
    await page.getByRole('button', { name: /^Assign$/ }).click()
    // The label is painted from assignIncident's own response, so this waits on the
    // server ACTION (gate + rate limit + update + audit + the awaited notify), not on
    // the router.refresh() behind it. expect's 5s default was racing that action under
    // CI load and this assertion hard-failed on three consecutive nightlies; 15s is the
    // allowance the rest of the suite gives a server round-trip.
    await expect(page.getByText(/Owner: (You|E2E Admin)/)).toBeVisible({ timeout: 15_000 })
    const { data } = await admin().from('sa_critical_incidents').select('assigned_to, assigned_by').eq('id', CI_ID).single()
    expect(data?.assigned_to).toBe(ADMIN_USER_ID)
    expect(data?.assigned_by).toBe(ADMIN_USER_ID)
  })
})
