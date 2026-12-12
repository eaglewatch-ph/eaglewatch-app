import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { saWindowOf } from './sa-seed-dates'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY - fixtures for e2e/sa-payroll-day-flags.spec.ts (A2 day reviews PR 2). Same guard and shape as sa-correction-requests-seed.ts:
//   SA        a throwaway Security Assistant LOGIN linked to a throwaway `sa` employee on the E2E detachment
//   reviewer  a throwaway ADMIN (not a super_admin), classification `operations` -> can EDIT reports-admin, and is NOT the SA
//   viewer    a throwaway ADMIN, classification `medical` + a `medical:reports-admin:write` restriction: may VIEW the admin day page, never edit
//             (a classification no other e2e seed restricts - corrections `materials`, requests `deployment` - so no restriction row is shared or purged)
//   DMC       a SUBMITTED, pending DMC for the SA in this seed's own `E2E-FLG-<start>` period (purged by prefix)
//   SP visit  ONE DATED SP inspection on the flagged work date (visit_date / end_date / start_time / end_time all set), so the
//             admin day page shows the typed visit line "Visit <start> <day> -> <end>" (SP_VISIT_START / SP_VISIT_END below, PHT)
// Ids and emails are this seed's own (not the day-reviews seed's), so the two specs never purge each other's rows.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-day-flags e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const SA_NAME = 'E2E Flags SA'
export const SA_EMAIL = 'e2e-flags-sa@example.test'
export const REVIEWER_EMAIL = 'e2e-flags-reviewer@example.test'
export const VIEWER_EMAIL = 'e2e-flags-viewer@example.test'
/** The dated SP visit's typed PHT wall-clock times (HH:MM, 24 h). */
export const SP_VISIT_START = '09:15'
export const SP_VISIT_END = '10:05'
const SA_USER_ID = 'e2c20000-0000-4000-8000-0000000000f0'
const SA_ID = 'e2c20000-0000-4000-8000-0000000000f1'
const REVIEWER_ID = 'e2c20000-0000-4000-8000-0000000000f2'
const INSPECTION_ID = 'e2c20000-0000-4000-8000-0000000000f3'
const VIEWER_ID = 'e2c20000-0000-4000-8000-0000000000f4'
const RESTRICTION = { classification: 'medical', section_key: 'reports-admin', restricted_action: 'write' }
const PERIOD_CODE_PREFIX = 'E2E-FLG-'
const SA_BATCH_NUMBER = 2

type Res = { error: { message: string } | null }

export async function seedSaDayFlags() {
  const s = db()
  const detachmentId = process.env.E2E_TEST_DETACHMENT_ID
  const password = process.env.E2E_TEST_PASSWORD
  if (!password || !detachmentId) throw new Error('sa-day-flags e2e needs E2E_TEST_PASSWORD + E2E_TEST_DETACHMENT_ID (source e2e/fixtures/test-env.sh)')

  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete notifications', await s.from('notifications').delete().in('recipient_id', [SA_USER_ID, REVIEWER_ID, VIEWER_ID]))
    ok('delete DMCs (cascades flags)', await s.from('sa_payroll_dmcs').delete().eq('sa_id', SA_ID))
    ok('delete inspection', await s.from('sa_inspections_sp').delete().eq('id', INSPECTION_ID))
    ok('delete roster link', await s.from('detachment_supervisors').delete().eq('employee_id', SA_ID))
    ok('delete periods', await s.from('payroll_periods').delete().like('period_code', `${PERIOD_CODE_PREFIX}%`))
    ok('delete SA', await s.from('employees').delete().eq('id', SA_ID))
    for (const id of [SA_USER_ID, REVIEWER_ID, VIEWER_ID]) {
      ok(`delete profile ${id}`, await s.from('profiles').delete().eq('id', id))
      const del = await s.auth.admin.deleteUser(id)
      if (del.error && !/not.?found/i.test(del.error.message)) errs.push(`delete auth user ${id}: ${del.error.message}`)
    }
    // local throwaway DB only (db() refuses anything else), so the row is removed whether or not this run inserted it
    ok('delete restriction', await s.from('admin_section_restrictions').delete().match(RESTRICTION))
    if (errs.length) throw new Error(`sa-day-flags e2e cleanup failed: ${errs.join('; ')}`)
  }

  const win = saWindowOf(addDaysPHT(todayPHT(), -3))
  await purge()
  try {
    for (const [id, email, name, profile] of [
      [SA_USER_ID, SA_EMAIL, SA_NAME, { roles: ['guard', 'supervisor', 'sa'], admin_classifications: [], last_accessibility_at: new Date().toISOString() }],
      [REVIEWER_ID, REVIEWER_EMAIL, 'E2E Flags Reviewer', { roles: ['admin'], admin_classifications: ['operations'] }],
      [VIEWER_ID, VIEWER_EMAIL, 'E2E Flags Viewer', { roles: ['admin'], admin_classifications: ['medical'] }],
    ] as const) {
      const u = await s.auth.admin.createUser({ id, email, password, email_confirm: true })
      if (u.error) throw new Error(`createUser(${email}): ${u.error.message}`)
      const p = await s.from('profiles').upsert({ id, email, full_name: name, status: 'active', ...profile }, { onConflict: 'id' })
      if (p.error) throw new Error(`profile(${email}): ${p.error.message}`)
    }
    const r = await s.from('admin_section_restrictions').insert(RESTRICTION)
    if (r.error) throw new Error(`restriction: ${r.error.message}`)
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
    const periodId = (per.data as { id: string }).id

    const sa = await s.from('employees').insert({ id: SA_ID, full_name: SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-FLG1', user_id: SA_USER_ID })
    if (sa.error) throw new Error(`SA: ${sa.error.message}`)
    const link = await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: SA_ID, position: 'Security Assistant' })
    if (link.error) throw new Error(`roster link: ${link.error.message}`)
    // A DATED SP inspection (visit_date + end_date + start_time + end_time all set): the day page shows the typed span, not the submit time.
    // submitted_at is deliberately later than the span, so a page that fell back to the legacy rule would show a different time.
    const insp = await s.from('sa_inspections_sp').insert({
      id: INSPECTION_ID, submitted_by: SA_USER_ID, sa_id: SA_ID, store_id: detachmentId, guard_name: 'E2E Test Guard',
      travel_time_mins: 10, time_spent_mins: 50, submitted_at: phtLocalToIso(`${win.start}T11:30`),
      visit_date: win.start, end_date: win.start, start_time: SP_VISIT_START, end_time: SP_VISIT_END,
      rm_mic_concerns: 'e2e: dated visit', uniform_hygiene_deviations: [],
    })
    if (insp.error) throw new Error(`inspection: ${insp.error.message}`)
    // A SUBMITTED, pending DMC: flags need submitted_at and review_status = 'pending'.
    const dmc = await s.from('sa_payroll_dmcs').insert({ sa_id: SA_ID, payroll_period_id: periodId, review_status: 'pending', submitted_at: new Date().toISOString() }).select('id').single()
    if (dmc.error) throw new Error(`DMC: ${dmc.error.message}`)

    return { saId: SA_ID, saUserId: SA_USER_ID, periodId, dmcId: (dmc.data as { id: string }).id, workDate: win.start, cleanup: purge }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
