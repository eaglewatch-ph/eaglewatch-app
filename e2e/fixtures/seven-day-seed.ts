import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY - fixtures for e2e/seven-day-duty.spec.ts. Same guard as the other seeds (local Supabase only, service role).
//   site     a throwaway detachment of its own: a detachment may have at most ONE Security Assistant (trigger), and the other SA specs link their SA to the shared
//            E2E_TEST_DETACHMENT_ID, so sharing it made this seed collide with them whenever they overlapped (parallel workers) or ran after this one (the link stays)
//   SA       a throwaway Security Assistant LOGIN linked to a throwaway `sa` employee on that site (roster link)
//   ADMIN 1  a throwaway admin (classification `operations`) who returns the justification
//   ADMIN 2  a DIFFERENT throwaway admin who approves it
//   guard    a throwaway guard with ONE pending 7th-day duty yesterday (a day-7 row, as reconcile would create it)
//   bulk     two more such guards, whose reasons the SA files in one send
// The 7th-day tables are append-only (their guard triggers refuse deletes), so nothing is purged: every run re-uses the same fixed ids and
// RESETS the duty row to "pending SA" (the earlier submissions and decisions stay as history, which the tab handles). The write functions refuse
// unless the feature is activated, and the activation migration is a no-op off Production, so the seed switches the feature on itself once
// (service_role holds UPDATE on the control row; activation is durable and immutable, so a run that finds it already on leaves it alone).
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`seven-day e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const SA_EMAIL = 'e2e-seven-sa@example.test'
export const ADMIN1_EMAIL = 'e2e-seven-admin1@example.test'
export const ADMIN2_EMAIL = 'e2e-seven-admin2@example.test'
export const SA_NAME = 'E2E Seven SA'
export const ADMIN2_NAME = 'E2E Seven Admin Two'
export const GUARD_NAME = 'E2E Seven Day Guard'
export const GUARD_CODE = 'E2E-7TH-G1'
const SA_USER_ID = 'e2c30000-0000-4000-8000-000000000001'
const ADMIN1_ID = 'e2c30000-0000-4000-8000-000000000002'
const ADMIN2_ID = 'e2c30000-0000-4000-8000-000000000003'
const SA_ID = 'e2c30000-0000-4000-8000-000000000004'
const GUARD_ID = 'e2c30000-0000-4000-8000-000000000005'
const DETACHMENT_ID = 'e2c30000-0000-4000-8000-000000000006'
const DETACHMENT_NAME = 'E2E Seven Day Site'
export const BULK_GUARDS = [
  { id: 'e2c30000-0000-4000-8000-000000000007', name: 'E2E Seven Bulk Guard One', code: 'E2E-7TH-B1' },
  { id: 'e2c30000-0000-4000-8000-000000000008', name: 'E2E Seven Bulk Guard Two', code: 'E2E-7TH-B2' },
] as const

export async function seedSevenDay() {
  const s = db()
  const detachmentId = DETACHMENT_ID
  const password = process.env.E2E_TEST_PASSWORD
  if (!password) throw new Error('seven-day e2e needs E2E_TEST_PASSWORD (source e2e/fixtures/test-env.sh)')
  // never deleted (the duty rows below point at it and the 7th-day tables are append-only), so every run re-uses it
  const site = await s.from('detachments').upsert({ id: detachmentId, name: DETACHMENT_NAME, area: 'NCR', city: 'Manila', status: 'operational', allows_consecutive_do: false }, { onConflict: 'id' })
  if (site.error) throw new Error(`site: ${site.error.message}`)

  for (const [id, email, name, profile] of [
    [SA_USER_ID, SA_EMAIL, SA_NAME, { roles: ['guard', 'supervisor', 'sa'], admin_classifications: [], last_accessibility_at: new Date().toISOString() }],
    [ADMIN1_ID, ADMIN1_EMAIL, 'E2E Seven Admin One', { roles: ['admin'], admin_classifications: ['operations'] }],
    [ADMIN2_ID, ADMIN2_EMAIL, ADMIN2_NAME, { roles: ['admin'], admin_classifications: ['operations'] }],
  ] as const) {
    const u = await s.auth.admin.createUser({ id, email, password, email_confirm: true })
    if (u.error && !/already|registered|exists/i.test(u.error.message)) throw new Error(`createUser(${email}): ${u.error.message}`)
    const p = await s.from('profiles').upsert({ id, email, full_name: name, status: 'active', ...profile }, { onConflict: 'id' })
    if (p.error) throw new Error(`profile(${email}): ${p.error.message}`)
  }
  const sa = await s.from('employees').upsert({ id: SA_ID, full_name: SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-7TH1', user_id: SA_USER_ID }, { onConflict: 'id' })
  if (sa.error) throw new Error(`SA: ${sa.error.message}`)
  // NOT upsert: the BEFORE INSERT trigger detachment_supervisors_sa_uniqueness() fires with a fresh NEW.id before ON CONFLICT resolves, so re-seeding an already-linked SA (the
  // retry of a failed attempt re-runs this seed on the same database) raised "at most one Security Assistant" and hid the real failure. Insert only when the link is missing.
  // a database seeded before this spec had a site of its own still holds the SA on the shared detachment, which blocks the other SA specs there
  const stale = await s.from('detachment_supervisors').delete().eq('employee_id', SA_ID).neq('detachment_id', detachmentId)
  if (stale.error) throw new Error(`stale roster link: ${stale.error.message}`)
  const have = await s.from('detachment_supervisors').select('id').eq('detachment_id', detachmentId).eq('employee_id', SA_ID).limit(1)
  if (have.error) throw new Error(`roster link lookup: ${have.error.message}`)
  if ((have.data ?? []).length === 0) {
    const link = await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: SA_ID, position: 'Security Assistant' })
    if (link.error) throw new Error(`roster link: ${link.error.message}`)
  }
  const guard = await s.from('employees').upsert({ id: GUARD_ID, full_name: GUARD_NAME, employee_type: 'guard', status: 'on_duty', guard_code: GUARD_CODE, detachment_id: detachmentId }, { onConflict: 'id' })
  if (guard.error) throw new Error(`guard: ${guard.error.message}`)

  const workDate = addDaysPHT(todayPHT(), -1)
  const streakStart = addDaysPHT(workDate, -6)
  const ctl = await s.from('seven_day_control').update({ activated_at: new Date().toISOString(), floor: streakStart }).eq('id', true).is('activated_at', null)
  if (ctl.error) throw new Error(`activate: ${ctl.error.message}`)
  const duty = await s.from('seven_day_duties').upsert({
    guard_id: GUARD_ID, work_date: workDate, detachment_id: detachmentId, client_kind: 'mcdonalds', shift: 'DS', streak_start: streakStart, streak_bounded: true,
    day_number: 7, status: 'pending_sa', pending_since: new Date().toISOString(), current_submission_id: null, current_decision_id: null, version: 1, missing_since: null,
  }, { onConflict: 'guard_id,work_date' }).select('id').single()
  if (duty.error) throw new Error(`duty: ${duty.error.message}`)
  for (const g of BULK_GUARDS) {
    const e = await s.from('employees').upsert({ id: g.id, full_name: g.name, employee_type: 'guard', status: 'on_duty', guard_code: g.code, detachment_id: detachmentId }, { onConflict: 'id' })
    if (e.error) throw new Error(`bulk guard: ${e.error.message}`)
    const d = await s.from('seven_day_duties').upsert({
      guard_id: g.id, work_date: workDate, detachment_id: detachmentId, client_kind: 'mcdonalds', shift: 'DS', streak_start: streakStart, streak_bounded: true,
      day_number: 7, status: 'pending_sa', pending_since: new Date().toISOString(), current_submission_id: null, current_decision_id: null, version: 1, missing_since: null,
    }, { onConflict: 'guard_id,work_date' })
    if (d.error) throw new Error(`bulk duty: ${d.error.message}`)
  }
  const det = await s.from('detachments').select('name').eq('id', detachmentId).single()
  if (det.error) throw new Error(`detachment: ${det.error.message}`)
  return { dutyId: (duty.data as { id: string }).id, workDate, streakStart, detachmentName: (det.data as { name: string }).name }
}
