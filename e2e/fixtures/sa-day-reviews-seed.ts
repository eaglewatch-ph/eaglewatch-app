import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, eachDayPHT, phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { lastEndedSaWindow } from './sa-seed-dates'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY — fixtures for e2e/sa-payroll-day-reviews.spec.ts (SA payroll day reviews, spec §8 cases 1-4). Same guard as sa-correction-requests-seed.ts.
//
//   SA        a throwaway Security Assistant LOGIN (roles guard/supervisor/sa) linked to a throwaway `sa` employee, assigned as
//             "Security Assistant" on the E2E province detachment (the payroll page's roster comes from detachment_supervisors). The
//             employee row ALSO lists the OWN admin below in `linked_user_ids`, so loadOwnEmployeeIds makes that admin "own" (case 4).
//   admin A   a throwaway ADMIN (not a super_admin), classification `operations` -> can EDIT reports-admin.
//   admin B   a second such admin (the "second admin" of case 2).
//   own       a third such admin whose login is an alias of the SA's employee: the SA's DMC is HIS OWN payroll (case 4).
//
// Data: two COMPLETED duties (Start 08:00 / End 18:00 PHT) on the first and second day of the period, and ONE SP inspection on the first day
// (10:00 PHT, 30 min on site, finding 'e2e: initial finding'). The period (batch 2, the SA batch) is ALWAYS this seed's own `E2E-DAY-<start>` row,
// purged by prefix, so it never races another spec's period. Ids are fixed so a killed run is swept by the next one.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-day-reviews e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const SA_NAME = 'E2E DayRev SA'
export const SA_EMAIL = 'e2e-dayrev-sa@example.test'
export const ADMIN_A_EMAIL = 'e2e-dayrev-a@example.test'
export const ADMIN_B_EMAIL = 'e2e-dayrev-b@example.test'
export const OWN_ADMIN_EMAIL = 'e2e-dayrev-own@example.test'
export const ADMIN_A_NAME = 'E2E DayRev Admin A'
export const ADMIN_B_NAME = 'E2E DayRev Admin B'
const OWN_ADMIN_NAME = 'E2E DayRev Own Admin'
const SA_USER_ID = 'e2c20000-0000-4000-8000-0000000000a0'
const SA_ID = 'e2c20000-0000-4000-8000-0000000000a1'
const ADMIN_A_ID = 'e2c20000-0000-4000-8000-0000000000c1'
const ADMIN_B_ID = 'e2c20000-0000-4000-8000-0000000000c2'
const OWN_ADMIN_ID = 'e2c20000-0000-4000-8000-0000000000c3'
const INSPECTION_ID = 'e2c20000-0000-4000-8000-0000000000d1'
const SOUNDOFF_IDS = [
  'e2c20000-0000-4000-8000-0000000000b1', 'e2c20000-0000-4000-8000-0000000000b2',
  'e2c20000-0000-4000-8000-0000000000b3', 'e2c20000-0000-4000-8000-0000000000b4',
]
const PERIOD_CODE_PREFIX = 'E2E-DAY-'
const SA_BATCH_NUMBER = 2
const INITIAL_FINDING = 'e2e: initial finding'

type Res = { error: { message: string } | null }

export async function seedSaDayReviews() {
  const s = db()
  const detachmentId = process.env.E2E_TEST_DETACHMENT_ID
  const password = process.env.E2E_TEST_PASSWORD
  if (!password || !detachmentId) throw new Error('sa-day-reviews e2e needs E2E_TEST_PASSWORD + E2E_TEST_DETACHMENT_ID (source e2e/fixtures/test-env.sh)')

  const userIds = [SA_USER_ID, ADMIN_A_ID, ADMIN_B_ID, OWN_ADMIN_ID]

  // Order matters: day reviews cascade from the DMC, the DMC and the records hang off the SA row, then the logins (day reviews and audit-style
  // rows reference auth.users). Throws when any step fails, so a dirty local DB is never reported as clean.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete notifications', await s.from('notifications').delete().in('recipient_id', userIds))
    ok('delete day reviews', await s.from('sa_payroll_day_reviews').delete().in('reviewed_by', userIds))
    ok('delete DMCs', await s.from('sa_payroll_dmcs').delete().eq('sa_id', SA_ID))
    ok('delete inspection', await s.from('sa_inspections_sp').delete().eq('id', INSPECTION_ID))
    ok('delete sound-offs', await s.from('sa_soundoffs').delete().eq('sa_id', SA_ID))
    ok('delete roster link', await s.from('detachment_supervisors').delete().eq('employee_id', SA_ID))
    ok('delete periods', await s.from('payroll_periods').delete().like('period_code', `${PERIOD_CODE_PREFIX}%`))
    ok('delete SA', await s.from('employees').delete().eq('id', SA_ID))
    for (const id of userIds) {
      ok(`delete profile ${id}`, await s.from('profiles').delete().eq('id', id))
      const del = await s.auth.admin.deleteUser(id)
      if (del.error && !/not.?found/i.test(del.error.message)) errs.push(`delete auth user ${id}: ${del.error.message}`)
    }
    if (errs.length) throw new Error(`sa-day-reviews e2e cleanup failed: ${errs.join('; ')}`)
  }

  // The LAST ENDED window, not the current one: the spec submits as the SA, and the SA can only submit from a period's last day.
  const win = lastEndedSaWindow(todayPHT())
  const firstDay = win.start
  const secondDay = addDaysPHT(win.start, 1)
  const total = eachDayPHT(win.start, win.end).length
  const soundoff = (id: string, type: 'start' | 'end', day: string) => ({
    id, sa_id: SA_ID, submitted_by: SA_USER_ID, status: 'on_duty', shift: 'DS', type,
    submitted_at: phtLocalToIso(`${day}T${type === 'start' ? '08:00' : '18:00'}`),
  })

  await purge()   // sweep leftovers from a killed run
  let periodId = ''
  let dmcId: string | null = null
  try {
    for (const [id, email, name, profile] of [
      [SA_USER_ID, SA_EMAIL, SA_NAME, { roles: ['guard', 'supervisor', 'sa'], admin_classifications: [], last_accessibility_at: new Date().toISOString() }],
      [ADMIN_A_ID, ADMIN_A_EMAIL, ADMIN_A_NAME, { roles: ['admin'], admin_classifications: ['operations'] }],
      [ADMIN_B_ID, ADMIN_B_EMAIL, ADMIN_B_NAME, { roles: ['admin'], admin_classifications: ['operations'] }],
      [OWN_ADMIN_ID, OWN_ADMIN_EMAIL, OWN_ADMIN_NAME, { roles: ['admin'], admin_classifications: ['operations'] }],
    ] as const) {
      const u = await s.auth.admin.createUser({ id, email, password, email_confirm: true })
      if (u.error) throw new Error(`createUser(${email}): ${u.error.message}`)
      const p = await s.from('profiles').upsert({ id, email, full_name: name, status: 'active', ...profile }, { onConflict: 'id' })
      if (p.error) throw new Error(`profile(${email}): ${p.error.message}`)
    }

    // Batch 2 is the SA batch and is seeded by the migrations (batch_number is UNIQUE): reuse it, create it only if a bare DB lacks it.
    const found = await s.from('payroll_batches').select('id').eq('batch_number', SA_BATCH_NUMBER).maybeSingle()
    if (found.error) throw new Error(`batch lookup: ${found.error.message}`)
    let batchId = (found.data as { id: string } | null)?.id
    if (!batchId) {
      const b = await s.from('payroll_batches').insert({ batch_number: SA_BATCH_NUMBER, start_day: 2, end_day: 16, receive_hours_day: 17, release_pay_day: 20, active: true }).select('id').single()
      if (b.error) throw new Error(`batch: ${b.error.message}`)
      batchId = (b.data as { id: string }).id
    }
    const per = await s.from('payroll_periods').insert({ period_code: `${PERIOD_CODE_PREFIX}${win.start}`, start_date: win.start, end_date: win.end, batch_id: batchId, status: 'open' }).select('id').single()
    if (per.error) throw new Error(`period: ${per.error.message}`)
    periodId = (per.data as { id: string }).id

    // user_id = the SA login; linked_user_ids = the OWN admin login, so loadOwnEmployeeIds(own admin) contains this employee (case 4)
    const sa = await s.from('employees').insert({
      id: SA_ID, full_name: SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-DAY1', user_id: SA_USER_ID, linked_user_ids: [OWN_ADMIN_ID],
    })
    if (sa.error) throw new Error(`SA: ${sa.error.message}`)
    const link = await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: SA_ID, position: 'Security Assistant' })
    if (link.error) throw new Error(`roster link: ${link.error.message}`)

    const so = await s.from('sa_soundoffs').insert([
      soundoff(SOUNDOFF_IDS[0], 'start', firstDay), soundoff(SOUNDOFF_IDS[1], 'end', firstDay),
      soundoff(SOUNDOFF_IDS[2], 'start', secondDay), soundoff(SOUNDOFF_IDS[3], 'end', secondDay),
    ])
    if (so.error) throw new Error(`sound-offs: ${so.error.message}`)

    // Columns as seeded in e2e/ai-grammar-filing.spec.ts. 10:00 PHT submitted, 30 min on site -> the visit starts 09:30 PHT on the first day.
    const insp = await s.from('sa_inspections_sp').insert({
      id: INSPECTION_ID, submitted_by: SA_USER_ID, sa_id: SA_ID, store_id: detachmentId, guard_name: 'E2E Test Guard',
      travel_time_mins: 10, time_spent_mins: 30, submitted_at: phtLocalToIso(`${firstDay}T10:00`),
      rm_mic_concerns: INITIAL_FINDING, uniform_hygiene_deviations: [],
    })
    if (insp.error) throw new Error(`inspection: ${insp.error.message}`)

    return {
      saId: SA_ID, saUserId: SA_USER_ID, periodId, firstDay, secondDay, total,
      /** Reads the DMC the SA's Submit created; call once after step a. */
      loadDmcId: async (): Promise<string> => {
        const r = await s.from('sa_payroll_dmcs').select('id').eq('sa_id', SA_ID).eq('payroll_period_id', periodId).maybeSingle()
        if (r.error || !r.data) throw new Error(`DMC lookup: ${r.error?.message ?? 'no DMC for the seeded period'}`)
        dmcId = (r.data as { id: string }).id
        return dmcId
      },
      dmcPath: (): string => {
        if (!dmcId) throw new Error('dmcPath() before loadDmcId()')
        return `/dashboard/reports/admin/sa-payroll/${dmcId}`
      },
      dayPath: (date: string): string => {
        if (!dmcId) throw new Error('dayPath() before loadDmcId()')
        return `/dashboard/reports/admin/sa-payroll/${dmcId}/day/${date}`
      },
      /** "An admin edited a finding after ticking": changes the day's visit data, not the pay fingerprint. */
      editFinding: async (text: string): Promise<void> => {
        const r = await s.from('sa_inspections_sp').update({ rm_mic_concerns: text }).eq('id', INSPECTION_ID)
        if (r.error) throw new Error(`edit finding: ${r.error.message}`)
      },
      /** review_status read with the service role, so "the forbidden approval did NOT happen" never rests on what the page shows. */
      dmcStatus: async (): Promise<string> => {
        const r = await s.from('sa_payroll_dmcs').select('review_status').eq('sa_id', SA_ID).eq('payroll_period_id', periodId).maybeSingle()
        if (r.error || !r.data) throw new Error(`DMC status: ${r.error?.message ?? 'no DMC for the seeded period'}`)
        return (r.data as { review_status: string }).review_status
      },
      /** Deletes one admin's ticks on the DMC (service role): makes an already-rendered page stale underneath the browser. */
      removeTicks: async (who: 'A' | 'B'): Promise<void> => {
        if (!dmcId) throw new Error('removeTicks() before loadDmcId()')
        const r = await s.from('sa_payroll_day_reviews').delete().eq('dmc_id', dmcId).eq('reviewed_by', who === 'A' ? ADMIN_A_ID : ADMIN_B_ID)
        if (r.error) throw new Error(`remove ticks: ${r.error.message}`)
      },
      cleanup: purge,
    }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
