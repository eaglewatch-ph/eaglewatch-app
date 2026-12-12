import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import fs from 'fs'
import path from 'path'
import { exactOption } from './fixtures/managed-picker'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// The guard-facing accessibility form's City picker, end to end as a real guard: the picker opens on the guard's current
// city, a city that is not in the shared list is offered as free text (a guard cannot add / rename / delete / undo), and
// filing the report saves the typed city on the report AND on the employee, and the canon triggers add it to
// option_list_values.
//
// Uses its OWN guard (E2E_TEST_ACCESS_GUARD_EMAIL, employee E2E_TEST_ACCESS_GUARD_ID, seeded by seed-db.mjs): filing a
// report rewrites the guard's city, so no other spec may sign in as it. It self-skips, like the other guard specs, when
// .auth/access-guard.json holds no cookies (E2E_TEST_ACCESS_GUARD_EMAIL unset or the seed not run).
const GUARD_STATE = path.join(__dirname, '.auth', 'access-guard.json')
const hasGuardFixture = (() => {
  try {
    const s = JSON.parse(fs.readFileSync(GUARD_STATE, 'utf8'))
    return Array.isArray(s.cookies) && s.cookies.length > 0
  } catch {
    return false
  }
})()

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

// Unique per run: --repeat-each / parallel workers can start in the same millisecond.
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

test.describe('Guard accessibility form: City picker', () => {
  test.skip(!hasGuardFixture, 'No seeded accessibility guard (set E2E_TEST_ACCESS_GUARD_EMAIL and run seed-db.mjs).')
  test.use({ storageState: GUARD_STATE })

  // Lazily initialised: admin() throws on a non-local URL, and module-scope calls run before the describe-level skip.
  let sb: ReturnType<typeof admin>
  let employeeId = ''
  let userId = ''
  let priorCity: string | null = null
  let priorLastAccessibilityAt: string | null = null
  // Set only once EVERY baseline read succeeded: Playwright runs afterAll even after a failed beforeAll, and restoring a
  // value that was never read would overwrite the guard's real data.
  let baselineCaptured = false
  const runCity = `E2E Access City ${uniq()}`

  test.beforeAll(async () => {
    sb = admin()
    const email = process.env.E2E_TEST_ACCESS_GUARD_EMAIL!
    const { data: users } = await sb.auth.admin.listUsers({ perPage: 200 })
    const u = users.users.find((x) => x.email?.toLowerCase() === email.toLowerCase())
    if (!u) throw new Error(`[e2e] no auth user for ${email} (run e2e/fixtures/seed-db.mjs)`)
    userId = u.id
    const { data: emp, error } = await sb
      .from('employees').select('id, city')
      .or(`user_id.eq.${u.id},linked_user_ids.cs.{${u.id}}`).limit(1).single()
    if (error || !emp) throw new Error(`[e2e] no employee for ${email}: ${error?.message}`)
    employeeId = emp.id
    priorCity = emp.city
    // A failed baseline read must stop the run: afterAll would otherwise "restore" a value it never read.
    const { data: prof, error: profErr } = await sb.from('profiles').select('last_accessibility_at').eq('id', u.id).single()
    if (profErr || !prof) throw new Error(`[e2e] could not read the guard's profile baseline: ${profErr?.message}`)
    priorLastAccessibilityAt = prof.last_accessibility_at ?? null
    baselineCaptured = true
  })

  // Put everything the run touched back, in dependency order: the run's report rows (only they carry the run's unique
  // city), then the employee's city, then the shared-list row the canon trigger added for the run's city (it can only go
  // once nothing uses it). Every step is attempted; any failure fails the run instead of leaving silent drift.
  test.afterAll(async () => {
    if (!sb || !employeeId || !baselineCaptured) return
    const failures: string[] = []
    const step = async (what: string, run: () => PromiseLike<{ error: { message: string } | null }>) => {
      const { error } = await run()
      if (error) failures.push(`${what}: ${error.message}`)
    }
    // F6: a report filed through the form carries an address check (and its log rows) that keep the report from being deleted: they go first.
    const { data: runReports, error: runReportsErr } = await sb.from('accessibility_reports').select('id').eq('employee_id', employeeId).eq('city', runCity)
    if (runReportsErr) failures.push(`read the run reports: ${runReportsErr.message}`)
    const runReportIds = ((runReports ?? []) as { id: string }[]).map((r) => r.id)
    if (runReportIds.length > 0) {
      await step('delete the run address-check events', () => sb.from('accessibility_address_check_events').delete().in('check_id', runReportIds))
      await step('delete the run address cases', () => sb.from('accessibility_address_cases').delete().in('check_id', runReportIds))
      await step('delete the run address checks', () => sb.from('accessibility_address_checks').delete().in('report_id', runReportIds))
    }
    await step('delete the run report', () => sb.from('accessibility_reports').delete().eq('employee_id', employeeId).eq('city', runCity))
    await step('restore the employee city', () => sb.from('employees').update({ city: priorCity }).eq('id', employeeId))
    await step('restore last_accessibility_at', () => sb.from('profiles').update({ last_accessibility_at: priorLastAccessibilityAt }).eq('id', userId))
    await step('delete the run city from the list', () => sb.from('option_list_values').delete().eq('list_key', 'city').ilike('label', runCity))
    if (failures.length) throw new Error(`[e2e] cleanup left drift — ${failures.join('; ')}`)
  })

  test('opens on the current city, offers a new city as free text, and saves it to the report, the employee and the shared list', async ({ page }) => {
    // The picker's initial value is what the DB says, not a constant.
    const { data: before } = await sb.from('employees').select('city').eq('id', employeeId).single()
    expect(before?.city, 'the seeded guard must have a starting city').toBeTruthy()

    await page.goto('/accessibility/new', { waitUntil: 'domcontentloaded', timeout: 90_000 })
    const trigger = page.getByRole('button', { name: 'City', exact: true })
    const search = page.getByRole('combobox', { name: 'Search City' })
    await expect(trigger).toBeVisible({ timeout: 60_000 })
    await expect(trigger).toContainText(before!.city!)

    // The trigger is server-rendered, so it is visible (and clickable) before React hydrates; a click in that window does
    // nothing. Retry the click until the menu is really open, but never toggle an open one shut.
    const openPicker = () => expect(async () => {
      if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click({ timeout: 2_000 })
      await expect(search).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
    // The visible <label> is wired to the trigger.
    const triggerId = await trigger.getAttribute('id')
    expect(triggerId).toBeTruthy()
    await expect(page.locator('label', { hasText: /^City/ })).toHaveAttribute('for', triggerId!)

    await openPicker()

    // The guard sees the shared list's existing cities (the starting one among them) but none of the admin affordances
    // BEFORE anything is typed: the zero counts are not an empty-list artefact. (The Add / Recent changes checks follow the fill.)
    await expect(page.getByRole('option', { name: exactOption(before!.city!) })).toHaveCount(1)
    await expect(page.getByRole('button', { name: /^(Rename|Delete|Undo)/ })).toHaveCount(0)

    await search.fill(runCity)

    // Free text only: the typed city is offered as "Use …", and none of the admin affordances exist for a guard.
    const useRow = page.getByRole('option', { name: `Use “${runCity}”` })
    await expect(useRow).toBeVisible()
    await expect(page.getByRole('option', { name: /^Add “/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Rename|Delete|Undo)/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Recent changes/ })).toHaveCount(0)

    await useRow.click()
    await expect(trigger).toContainText(runCity)

    // Every other required field is pre-filled from the seed, so this is the only change.
    await page.getByRole('button', { name: 'Submit Accessibility Report' }).click()

    // The server action files the report and redirects away; wait on the data, which is what this spec is about.
    await expect.poll(async () => {
      const { data } = await sb.from('accessibility_reports').select('id, city').eq('employee_id', employeeId).eq('city', runCity)
      return data?.length ?? 0
    }, { timeout: 90_000, message: 'the report row with the typed city' }).toBe(1)

    const { data: report } = await sb.from('accessibility_reports')
      .select('city, had_changes, changed_fields, submitted_by').eq('employee_id', employeeId).eq('city', runCity).single()
    expect(report?.city).toBe(runCity)
    expect(report?.submitted_by).toBe(userId)
    expect(report?.had_changes).toBe(true)
    expect(report?.changed_fields).toContain('city')

    const { data: emp } = await sb.from('employees').select('city').eq('id', employeeId).single()
    expect(emp?.city).toBe(runCity)

    // The canon trigger put the typed city into the shared list (case-insensitive, one row).
    const { data: listed } = await sb.from('option_list_values').select('label').eq('list_key', 'city').ilike('label', runCity)
    expect(listed?.map((r) => r.label)).toEqual([runCity])

    // Back on the form the picker now opens on the new city, and the guard's own session can read it from the list.
    await page.goto('/accessibility/new', { waitUntil: 'domcontentloaded', timeout: 90_000 })
    await expect(trigger).toContainText(runCity, { timeout: 60_000 })
    await openPicker()
    await search.fill(runCity)
    await expect(page.getByRole('option', { name: new RegExp(`^${runCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) })).toHaveCount(1)
    await expect(page.getByRole('option', { name: `Use “${runCity}”` })).toHaveCount(0)
  })
})
