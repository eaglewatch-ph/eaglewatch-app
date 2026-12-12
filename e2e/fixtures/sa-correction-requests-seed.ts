import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { lastEndedSaWindow, secondStartDay } from './sa-seed-dates'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY — fixtures for e2e/sa-payroll-correction-requests.spec.ts (PR 4b). Same guard as sa-corrections-seed.ts.
//
//   SA        a throwaway Security Assistant LOGIN (roles guard/supervisor/sa, the shape computeRolesForEmployeeType('sa') gives) linked
//             to a throwaway `sa` employee, assigned as "Security Assistant" on the E2E province detachment (the payroll page's roster
//             comes from detachment_supervisors), with ONE orphan Start three days before the end of the last ended SA window. `addOrphanStart()` adds a second one later.
//   reviewer  a throwaway ADMIN (not a super_admin), classification `operations` -> can EDIT reports-admin.
//   viewer    a throwaway ADMIN, classification `deployment` + a `deployment:reports-admin:write` restriction -> may VIEW, never edit.
//             (A classification no other e2e seed uses - sa-corrections-seed.ts has `materials` - so the two specs never share, or purge, a restriction row.)
//
// The SA payroll period the Starts sit in (batch 2, starting on the 1st or 16th; the last window that has ended, so the SA may submit it) is ALWAYS this seed's own `E2E-REQ-<start>` row (a twin
// window is legal: the unique key is (batch_id, period_code)), purged by prefix, so it never races sa-corrections-seed.ts's `E2E-COR-` period
// under fullyParallel. Ids are fixed so a killed run is swept by the next one.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-correction-requests e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const SA_NAME = 'E2E Requests SA'
export const SA_EMAIL = 'e2e-requests-sa@example.test'
export const REVIEWER_EMAIL = 'e2e-requests-reviewer@example.test'
export const VIEW_ONLY_EMAIL = 'e2e-requests-viewer@example.test'
const SA_USER_ID = 'e2c10000-0000-4000-8000-0000000000a0'
const SA_ID = 'e2c10000-0000-4000-8000-0000000000a1'
const START_A_ID = 'e2c10000-0000-4000-8000-0000000000b1'
const START_B_ID = 'e2c10000-0000-4000-8000-0000000000b2'
const REVIEWER_ID = 'e2c10000-0000-4000-8000-0000000000c1'
const VIEW_ONLY_ID = 'e2c10000-0000-4000-8000-0000000000c2'
const RESTRICTION = { classification: 'deployment', section_key: 'reports-admin', restricted_action: 'write' }
const PERIOD_CODE_PREFIX = 'E2E-REQ-'
const SA_BATCH_NUMBER = 2

type Res = { error: { message: string } | null }

export async function seedSaCorrectionRequests() {
  const s = db()
  const detachmentId = process.env.E2E_TEST_DETACHMENT_ID
  const password = process.env.E2E_TEST_PASSWORD
  if (!password || !detachmentId) throw new Error('sa-correction-requests e2e needs E2E_TEST_PASSWORD + E2E_TEST_DETACHMENT_ID (source e2e/fixtures/test-env.sh)')

  // Order matters: the SA row first (its corrections / sound-offs / DMCs cascade; corrections.requested_by has no cascade onto
  // auth.users), then the logins. Throws when any step fails, so a dirty local DB is never reported as clean.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete notifications', await s.from('notifications').delete().in('recipient_id', [SA_USER_ID, REVIEWER_ID, VIEW_ONLY_ID]))
    ok('delete admin notifications', await s.from('admin_notifications').delete().eq('type', 'sa_payroll.correction_requested').eq('payload->>saId', SA_ID))
    ok('delete corrections', await s.from('sa_soundoff_corrections').delete().eq('sa_id', SA_ID))
    ok('delete DMCs', await s.from('sa_payroll_dmcs').delete().eq('sa_id', SA_ID))
    ok('delete sound-offs', await s.from('sa_soundoffs').delete().eq('sa_id', SA_ID))
    ok('delete roster link', await s.from('detachment_supervisors').delete().eq('employee_id', SA_ID))
    ok('delete periods', await s.from('payroll_periods').delete().like('period_code', `${PERIOD_CODE_PREFIX}%`))
    ok('delete SA', await s.from('employees').delete().eq('id', SA_ID))
    for (const id of [SA_USER_ID, REVIEWER_ID, VIEW_ONLY_ID]) {
      ok(`delete profile ${id}`, await s.from('profiles').delete().eq('id', id))
      const del = await s.auth.admin.deleteUser(id)
      if (del.error && !/not.?found/i.test(del.error.message)) errs.push(`delete auth user ${id}: ${del.error.message}`)
    }
    // local throwaway DB only (db() refuses anything else)
    ok('delete restriction', await s.from('admin_section_restrictions').delete().match(RESTRICTION))
    if (errs.length) throw new Error(`sa-correction-requests e2e cleanup failed: ${errs.join('; ')}`)
  }

  // The LAST ENDED window, not the current one: the spec submits as the SA, and the SA can only submit from a period's last day. The
  // first Start sits three days before that window's end (windows are >= 15 days, so it is always inside).
  const win = lastEndedSaWindow(todayPHT())
  const filedOn = addDaysPHT(win.end, -3)
  // the second Start sits in the SAME window, at least 25 h from the first (see secondStartDay): the End the correction adds to the first
  // Start (Start+1h) must not pair with it
  const secondOn = secondStartDay(filedOn, win)
  const startRow = (id: string, day: string) => ({
    id, sa_id: SA_ID, submitted_by: SA_USER_ID, status: 'on_duty', shift: 'DS', type: 'start',
    // noon PHT, a calendar day or more ago: unpaired and well past the 24 h pairing window
    submitted_at: phtLocalToIso(`${day}T12:00`),
  })

  await purge()   // sweep leftovers from a killed run
  try {
    for (const [id, email, name, profile] of [
      [SA_USER_ID, SA_EMAIL, SA_NAME, { roles: ['guard', 'supervisor', 'sa'], admin_classifications: [], last_accessibility_at: new Date().toISOString() }],
      [REVIEWER_ID, REVIEWER_EMAIL, 'E2E Requests Reviewer', { roles: ['admin'], admin_classifications: ['operations'] }],
      [VIEW_ONLY_ID, VIEW_ONLY_EMAIL, 'E2E Requests Viewer', { roles: ['admin'], admin_classifications: ['deployment'] }],
    ] as const) {
      const u = await s.auth.admin.createUser({ id, email, password, email_confirm: true })
      if (u.error) throw new Error(`createUser(${email}): ${u.error.message}`)
      const p = await s.from('profiles').upsert({ id, email, full_name: name, status: 'active', ...profile }, { onConflict: 'id' })
      if (p.error) throw new Error(`profile(${email}): ${p.error.message}`)
    }
    const r = await s.from('admin_section_restrictions').insert(RESTRICTION)
    if (r.error) throw new Error(`restriction: ${r.error.message}`)

    // Batch 2 is the SA batch and is seeded by the migrations (batch_number is UNIQUE): reuse it, create it only if a bare DB lacks it.
    const found = await s.from('payroll_batches').select('id').eq('batch_number', SA_BATCH_NUMBER).maybeSingle()
    if (found.error) throw new Error(`batch lookup: ${found.error.message}`)
    let batchId = (found.data as { id: string } | null)?.id
    if (!batchId) {
      const b = await s.from('payroll_batches').insert({ batch_number: SA_BATCH_NUMBER, start_day: 2, end_day: 16, receive_hours_day: 17, release_pay_day: 20, active: true }).select('id').single()
      if (b.error) throw new Error(`batch: ${b.error.message}`)
      batchId = (b.data as { id: string }).id
    }
    // The period the Starts sit in: always our own (see the header), never one another spec could also be using.
    const per = await s.from('payroll_periods').insert({ period_code: `${PERIOD_CODE_PREFIX}${win.start}`, start_date: win.start, end_date: win.end, batch_id: batchId, status: 'open' }).select('id').single()
    if (per.error) throw new Error(`period: ${per.error.message}`)
    const periodId = (per.data as { id: string }).id

    const sa = await s.from('employees').insert({ id: SA_ID, full_name: SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-REQ1', user_id: SA_USER_ID })
    if (sa.error) throw new Error(`SA: ${sa.error.message}`)
    const link = await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: SA_ID, position: 'Security Assistant' })
    if (link.error) throw new Error(`roster link: ${link.error.message}`)
    const so = await s.from('sa_soundoffs').insert(startRow(START_A_ID, filedOn))
    if (so.error) throw new Error(`sound-off: ${so.error.message}`)

    return {
      saId: SA_ID, saUserId: SA_USER_ID, periodId,
      /** A second open duty (another orphan Start in the same window), for the reject / cancel scenarios. */
      addOrphanStart: async () => {
        const ins = await s.from('sa_soundoffs').insert(startRow(START_B_ID, secondOn))
        if (ins.error) throw new Error(`second sound-off: ${ins.error.message}`)
      },
      cleanup: purge,
    }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
