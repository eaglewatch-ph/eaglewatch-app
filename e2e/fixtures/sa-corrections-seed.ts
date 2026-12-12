import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, monthBoundsPHT, phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY — creates two throwaway ADMIN logins (neither is a super_admin), one throwaway SA with a single orphan Start filed
// three PHT days ago, the SA payroll period that Start sits in (a batch-2 period starting on the 1st or 16th; WITHOUT a period the
// preview has no cell to show and the Fix button never renders), and one section restriction. Same guard as store-groups-seed.ts / duplicate-stores-seed.ts.
//
//   corrector  roles [admin], classification `operations`  -> can EDIT reports-admin (not a super admin: the point of the spec)
//   view-only  roles [admin], classification `materials`   -> `materials:reports-admin:write` restriction: may VIEW, never edit
//
// Ids are fixed so a killed run is swept by the next one. Everything is removed by cleanup().
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-corrections e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const SA_NAME = 'E2E Corrections SA'
export const CORRECTOR_EMAIL = 'e2e-corrector@example.test'
export const VIEW_ONLY_EMAIL = 'e2e-corrections-viewer@example.test'
const SA_ID = 'e2c00000-0000-4000-8000-0000000000a1'
const SOUNDOFF_ID = 'e2c00000-0000-4000-8000-0000000000b1'
const CORRECTOR_ID = 'e2c00000-0000-4000-8000-0000000000c1'
const VIEW_ONLY_ID = 'e2c00000-0000-4000-8000-0000000000c2'
const RESTRICTION = { classification: 'materials', section_key: 'reports-admin', restricted_action: 'write' }
const PERIOD_CODE_PREFIX = 'E2E-COR-'
const SA_BATCH_NUMBER = 2

/** The bi-monthly SA window (1st-15th or 16th-end of month) that contains a PHT date. Date strings only, no clock arithmetic. */
function saWindowOf(date: string): { start: string; end: string } {
  const ym = date.slice(0, 7)
  if (Number(date.slice(8, 10)) < 16) return { start: `${ym}-01`, end: `${ym}-15` }
  return { start: `${ym}-16`, end: addDaysPHT(monthBoundsPHT(ym).to, -1) }
}

type Res = { error: { message: string } | null }

export async function seedSaCorrections() {
  const s = db()
  let insertedBatchId: string | null = null
  const password = process.env.E2E_TEST_PASSWORD
  if (!password) throw new Error('sa-corrections e2e needs E2E_TEST_PASSWORD (source e2e/fixtures/test-env.sh)')

  // Order matters: the SA row first (its corrections / sound-offs cascade; corrections.requested_by has no cascade onto
  // auth.users), then the logins. Throws when any step fails, so a dirty local DB is never reported as clean.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete corrections', await s.from('sa_soundoff_corrections').delete().eq('sa_id', SA_ID))
    ok('delete sound-offs', await s.from('sa_soundoffs').delete().eq('sa_id', SA_ID))
    // the period (and, if this run had to create it, the batch) go after the sound-offs and before the SA
    ok('delete period', await s.from('payroll_periods').delete().like('period_code', `${PERIOD_CODE_PREFIX}%`))
    if (insertedBatchId) ok('delete batch', await s.from('payroll_batches').delete().eq('id', insertedBatchId))
    ok('delete SA', await s.from('employees').delete().eq('id', SA_ID))
    for (const id of [CORRECTOR_ID, VIEW_ONLY_ID]) {
      ok(`delete profile ${id}`, await s.from('profiles').delete().eq('id', id))
      const del = await s.auth.admin.deleteUser(id)
      if (del.error && !/not.?found/i.test(del.error.message)) errs.push(`delete auth user ${id}: ${del.error.message}`)
    }
    // local throwaway DB only (db() refuses anything else), so the row is removed whether or not this run inserted it
    ok('delete restriction', await s.from('admin_section_restrictions').delete().match(RESTRICTION))
    if (errs.length) throw new Error(`sa-corrections e2e cleanup failed: ${errs.join('; ')}`)
  }

  await purge()   // sweep leftovers from a killed run
  try {
    for (const [id, email, name, classification] of [
      [CORRECTOR_ID, CORRECTOR_EMAIL, 'E2E Corrector', 'operations'],
      [VIEW_ONLY_ID, VIEW_ONLY_EMAIL, 'E2E Corrections Viewer', 'materials'],
    ] as const) {
      const u = await s.auth.admin.createUser({ id, email, password, email_confirm: true })
      if (u.error) throw new Error(`createUser(${email}): ${u.error.message}`)
      const p = await s.from('profiles').upsert({ id, email, full_name: name, roles: ['admin'], admin_classifications: [classification], status: 'active' }, { onConflict: 'id' })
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
      insertedBatchId = batchId
    }
    const filedOn = addDaysPHT(todayPHT(), -3)
    const win = saWindowOf(filedOn)
    const per = await s.from('payroll_periods').insert({ period_code: `${PERIOD_CODE_PREFIX}${win.start}`, start_date: win.start, end_date: win.end, batch_id: batchId, status: 'open' })
    if (per.error) throw new Error(`period: ${per.error.message}`)
    const sa = await s.from('employees').insert({ id: SA_ID, full_name: SA_NAME, employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-COR1' })
    if (sa.error) throw new Error(`SA: ${sa.error.message}`)
    // One orphan Start, three days old (no End, so an open duty), filed by the corrector's login id (submitted_by is only a FK).
    const so = await s.from('sa_soundoffs').insert({
      id: SOUNDOFF_ID, sa_id: SA_ID, submitted_by: CORRECTOR_ID, status: 'on_duty', shift: 'DS', type: 'start',
      // noon PHT three calendar days ago: unpaired and well past the 24 h pairing window
      submitted_at: phtLocalToIso(`${filedOn}T12:00`),
    })
    if (so.error) throw new Error(`sound-off: ${so.error.message}`)
    return { saId: SA_ID, soundoffId: SOUNDOFF_ID, correctorId: CORRECTOR_ID, db: s, cleanup: purge }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
