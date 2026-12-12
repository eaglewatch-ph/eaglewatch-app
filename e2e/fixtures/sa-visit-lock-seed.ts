import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { lastEndedSaWindow, saWindowOf } from './sa-seed-dates'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY — fixtures for e2e/sa-visit-lock-and-early-filter.spec.ts. Same guard and shape as sa-correction-requests-seed.ts.
//
//   lock SA     a throwaway Security Assistant LOGIN (roles guard/supervisor/sa) linked to a throwaway `sa` employee, with ONE DMC on this seed's
//               own `E2E-VLE-NOW-<start>` period: the SA window that holds TODAY (PHT). The spec flips that DMC's state through setLockDmc()
//               with the service role (the Submit button's date gate would refuse a submit in a period that has not ended).
//   early SA    two throwaway `sa` employees (no login) with a pending, submitted DMC each on this seed's own `E2E-VLE-END-<start>` period, the last
//   late SA     ended SA window: `early` submitted_at two days BEFORE the period's last day (PHT), `late` the day AFTER it.
//   reviewer    a throwaway ADMIN (not a super_admin), classification `operations` -> can open the admin SA payroll queue.
//
// The periods are ALWAYS this seed's own (a twin window is legal: the unique key is (batch_id, period_code)), purged by prefix, so no other
// spec's period is shared. Ids are fixed so a killed run is swept by the next one.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-visit-lock e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const LOCK_SA_NAME = 'E2E Visit Lock SA'
export const EARLY_SA_NAME = 'E2E Submitted Early SA'
export const LATE_SA_NAME = 'E2E Submitted Late SA'
export const LOCK_SA_EMAIL = 'e2e-visit-lock-sa@example.test'
export const REVIEWER_EMAIL = 'e2e-visit-lock-reviewer@example.test'
const LOCK_SA_USER_ID = 'e2c20000-0000-4000-8000-0000000000a0'
const LOCK_SA_ID = 'e2c20000-0000-4000-8000-0000000000a1'
const EARLY_SA_ID = 'e2c20000-0000-4000-8000-0000000000a2'
const LATE_SA_ID = 'e2c20000-0000-4000-8000-0000000000a3'
const REVIEWER_ID = 'e2c20000-0000-4000-8000-0000000000c1'
const PERIOD_CODE_PREFIX = 'E2E-VLE-'
const SA_BATCH_NUMBER = 2

type Res = { error: { message: string } | null }

/** The DMC states the banner spec walks through. `draft` is pending with no submitted_at; `denied` keeps a submitted_at on purpose (a stricter test of "denied is not locked"). */
export type LockDmcState = 'submitted' | 'draft' | 'denied' | 'approved'

export async function seedSaVisitLock() {
  const s = db()
  const detachmentId = process.env.E2E_TEST_DETACHMENT_ID
  const password = process.env.E2E_TEST_PASSWORD
  if (!password || !detachmentId) throw new Error('sa-visit-lock e2e needs E2E_TEST_PASSWORD + E2E_TEST_DETACHMENT_ID (source e2e/fixtures/test-env.sh)')

  const saIds = [LOCK_SA_ID, EARLY_SA_ID, LATE_SA_ID]
  // Order matters: the periods and SA rows first (their DMCs cascade), then the logins. Throws when any step fails, so a dirty local DB is never reported as clean.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete notifications', await s.from('notifications').delete().in('recipient_id', [LOCK_SA_USER_ID, REVIEWER_ID]))
    ok('delete DMCs', await s.from('sa_payroll_dmcs').delete().in('sa_id', saIds))
    ok('delete roster link', await s.from('detachment_supervisors').delete().in('employee_id', saIds))
    ok('delete periods', await s.from('payroll_periods').delete().like('period_code', `${PERIOD_CODE_PREFIX}%`))
    ok('delete SAs', await s.from('employees').delete().in('id', saIds))
    for (const id of [LOCK_SA_USER_ID, REVIEWER_ID]) {
      ok(`delete profile ${id}`, await s.from('profiles').delete().eq('id', id))
      const del = await s.auth.admin.deleteUser(id)
      if (del.error && !/not.?found/i.test(del.error.message)) errs.push(`delete auth user ${id}: ${del.error.message}`)
    }
    if (errs.length) throw new Error(`sa-visit-lock e2e cleanup failed: ${errs.join('; ')}`)
  }

  await purge()   // sweep leftovers from a killed run
  try {
    for (const [id, email, name, profile] of [
      [LOCK_SA_USER_ID, LOCK_SA_EMAIL, LOCK_SA_NAME, { roles: ['guard', 'supervisor', 'sa'], admin_classifications: [], last_accessibility_at: new Date().toISOString() }],
      [REVIEWER_ID, REVIEWER_EMAIL, 'E2E Visit Lock Reviewer', { roles: ['admin'], admin_classifications: ['operations'] }],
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
    const period = async (code: string, win: { start: string; end: string }): Promise<string> => {
      const per = await s.from('payroll_periods').insert({ period_code: `${PERIOD_CODE_PREFIX}${code}-${win.start}`, start_date: win.start, end_date: win.end, batch_id: batchId, status: 'open' }).select('id').single()
      if (per.error) throw new Error(`period ${code}: ${per.error.message}`)
      return (per.data as { id: string }).id
    }
    // The window that holds today (the visit-date banner reads periods overlapping today-7..today) and the last window that has ended (the "early" lens).
    const nowWin = saWindowOf(todayPHT())
    const endedWin = lastEndedSaWindow(todayPHT())
    const nowPeriodId = await period('NOW', nowWin)
    const endedPeriodId = await period('END', endedWin)

    const sas = await s.from('employees').insert([
      { id: LOCK_SA_ID, full_name: LOCK_SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-VLK1', user_id: LOCK_SA_USER_ID },
      { id: EARLY_SA_ID, full_name: EARLY_SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-VLK2' },
      { id: LATE_SA_ID, full_name: LATE_SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-VLK3' },
    ])
    if (sas.error) throw new Error(`SAs: ${sas.error.message}`)
    const link = await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: LOCK_SA_ID, position: 'Security Assistant' })
    if (link.error) throw new Error(`roster link: ${link.error.message}`)

    // Two pending, submitted DMCs on the ended period: submitted before the period's last day (PHT), and after it. Noon PHT, so no UTC-day edge.
    const dmc = await s.from('sa_payroll_dmcs').insert([
      { sa_id: EARLY_SA_ID, payroll_period_id: endedPeriodId, review_status: 'pending', submitted_at: phtLocalToIso(`${addDaysPHT(endedWin.end, -2)}T12:00`) },
      { sa_id: LATE_SA_ID, payroll_period_id: endedPeriodId, review_status: 'pending', submitted_at: phtLocalToIso(`${addDaysPHT(endedWin.end, 1)}T12:00`) },
    ])
    if (dmc.error) throw new Error(`early/late DMCs: ${dmc.error.message}`)

    return {
      endedPeriodId,
      /** Puts the lock SA's DMC on today's period into `state` (service role: the app's Submit would refuse a period that has not ended).
       *  `submittedAt` overrides the submit time (default: now); pass a past time to make a submitted DMC "early" even on the window's last day. */
      setLockDmc: async (state: LockDmcState, submittedAt?: string): Promise<void> => {
        const row = {
          sa_id: LOCK_SA_ID, payroll_period_id: nowPeriodId,
          review_status: state === 'approved' ? 'approved' : state === 'denied' ? 'denied' : 'pending',
          submitted_at: state === 'draft' ? null : (submittedAt ?? new Date().toISOString()),
          reviewed_at: state === 'approved' || state === 'denied' ? new Date().toISOString() : null,
          reviewer_id: state === 'approved' || state === 'denied' ? REVIEWER_ID : null,
        }
        const r = await s.from('sa_payroll_dmcs').upsert(row, { onConflict: 'sa_id,payroll_period_id' })
        if (r.error) throw new Error(`set lock DMC ${state}: ${r.error.message}`)
      },
      cleanup: purge,
    }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
