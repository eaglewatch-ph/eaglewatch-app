import { spawnSync } from 'node:child_process'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { halfDates, halfOf, prevHalf } from '@/lib/timesheet/half-month'
import { isLocalSupabaseUrl } from './local-url.mjs'
import { dbContainerForApiUrl } from './mcdo-uirs-required.mjs'

// LOCAL ONLY — fixtures for e2e/mcdo-timesheet.spec.ts (the McDonald's DTR page). Own stores, logins and guards with fixed ids under the
// McDonalds client (looked up by name, never deleted); purged before and after, so a killed run is swept by the next one.
//
//   NORTH   SA One's store: 2 day posts of 12 hours. Ana (files sound-offs) and Ben (never does, so the app calls him silent).
//   SOUTH   SA Two's store: 1 day post. Cal.
//   logins  two SAs, the McDonalds head SA (sa_client_heads) and a supervisor.
//
// The half month is the one BEFORE the last ended one, so every duty in it is over whatever the day or hour of the run.
//
// Two things need a database session (psql in the stack's own container, as mcdo-uirs-required.mjs does), because service_role only reads
// these tables: the client's timesheet_clients row, and the purge of the timesheet_* rows. Everything else goes in with the service role.

const fixed = (n: number) => `e2e75000-0000-4000-8000-${String(n).padStart(12, '0')}`

const NORTH_ID = fixed(1)
const SOUTH_ID = fixed(2)
const SA_ONE = { user: fixed(11), employee: fixed(21), email: 'e2e-timesheet-sa1@example.test', name: 'E2E Timesheet SA One' }
const SA_TWO = { user: fixed(12), employee: fixed(22), email: 'e2e-timesheet-sa2@example.test', name: 'E2E Timesheet SA Two' }
const HEAD = { user: fixed(13), employee: fixed(23), email: 'e2e-timesheet-head@example.test', name: 'E2E Timesheet Head SA' }
const SUPERVISOR = { user: fixed(14), employee: null, email: 'e2e-timesheet-super@example.test', name: 'E2E Timesheet Supervisor' }
const ANA = { id: fixed(31), name: 'E2E Timesheet Guard Ana' }
const BEN = { id: fixed(32), name: 'E2E Timesheet Guard Ben' }
const CAL = { id: fixed(33), name: 'E2E Timesheet Guard Cal' }

const STORES = [NORTH_ID, SOUTH_ID]
const PEOPLE = [SA_ONE, SA_TWO, HEAD, SUPERVISOR]
const GUARD_IDS = [ANA.id, BEN.id, CAL.id]
const EMPLOYEE_IDS = [...PEOPLE.flatMap((p) => (p.employee ? [p.employee] : [])), ...GUARD_IDS]

export const TIMESHEET_EMAILS = { saOne: SA_ONE.email, saTwo: SA_TWO.email, head: HEAD.email, supervisor: SUPERVISOR.email }

function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`mcdo-timesheet e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

/** Statements as postgres in the local stack's db container. */
function localSql(sql: string): void {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`mcdo-timesheet e2e refuses non-local Supabase: ${url}`)
  const ps = spawnSync('docker', ['ps', '--format', '{{.Names}}\t{{.Ports}}'], { encoding: 'utf8' })
  const container = dbContainerForApiUrl(url, String(ps.stdout ?? ''))
  if (!container) throw new Error(`no local db container serves ${url}`)
  const r = spawnSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: sql, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`local SQL refused: ${String(r.stderr ?? '').trim().split('\n')[0]}`)
}

type Res = { error: { message: string } | null }

export async function seedMcdoTimesheet() {
  const s = db()
  const password = process.env.E2E_TEST_PASSWORD
  if (!password) throw new Error('mcdo-timesheet e2e needs E2E_TEST_PASSWORD (source e2e/fixtures/test-env.sh)')
  const must = (what: string, r: Res) => { if (r.error) throw new Error(`${what}: ${r.error.message}`) }

  // Timesheet rows first (their keys to stores and guards are NO ACTION), then what hangs off the guards and stores, then the people.
  async function purge() {
    const stores = STORES.map((id) => `'${id}'`).join(', ')
    localSql(
      [
        `delete from public.timesheet_requests where detachment_id in (${stores}) or other_detachment_id in (${stores});`,
        ...['days', 'empty_posts', 'guards', 'periods', 'compare_stores', 'log'].map((t) => `delete from public.timesheet_${t} where detachment_id in (${stores});`),
      ].join('\n'),
    )
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete sound-offs', await s.from('guard_soundoffs').delete().in('guard_id', GUARD_IDS))
    ok('delete records', await s.from('dtr_entries').delete().in('guard_id', GUARD_IDS))
    ok('delete orders', await s.from('idof_entries').delete().in('detachment_id', STORES))
    ok('delete roster links', await s.from('detachment_supervisors').delete().in('detachment_id', STORES))
    ok('delete head grant', await s.from('sa_client_heads').delete().eq('employee_id', HEAD.employee))
    ok('delete employees', await s.from('employees').delete().in('id', EMPLOYEE_IDS))
    ok('delete stores', await s.from('detachments').delete().in('id', STORES))
    for (const { user } of PEOPLE) {
      ok(`delete profile ${user}`, await s.from('profiles').delete().eq('id', user))
      const del = await s.auth.admin.deleteUser(user)
      if (del.error && !/not.?found/i.test(del.error.message)) errs.push(`delete auth user ${user}: ${del.error.message}`)
    }
    if (errs.length) throw new Error(`mcdo-timesheet e2e cleanup refused: ${errs.join('; ')}`)
  }

  const half = prevHalf(prevHalf(halfOf(todayPHT())))
  const dates = halfDates(half)
  /** One date per thing the walk does; every other date is a plain 12-hour duty. */
  const day = { rounded: dates[1], fillOne: dates[3], fillTwo: dates[4], twoStores: dates[6], half: dates[8] }

  const at = (date: string, time: string) => phtLocalToIso(`${date}T${time}`)!
  const record = (guardId: string, storeId: string, date: string, end = '19:00', hours = 12) => ({
    guard_id: guardId, detachment_id: storeId, work_date: date, status: 'present', shift: 'DS', hours_worked: hours,
    time_in: at(date, '07:00'), time_out: at(date, end), source: 'soundoff',
  })
  /** A sound-off as the guard's phone sends it: the database makes (or completes) the day's time record from it. */
  const soundoff = (type: 'start' | 'end', time: string) => ({
    guard_id: ANA.id, submitted_by: SA_ONE.user, detachment_id: NORTH_ID, shift: 'DS', type, submitted_at: at(day.half, time), filed_on_behalf: false,
  })

  await purge() // sweep leftovers from a killed run
  try {
    const found = await s.from('clients').select('id').eq('name', 'McDonalds').limit(1).maybeSingle()
    must('client lookup', found)
    let clientId = (found.data as { id: string } | null)?.id
    if (!clientId) {
      const made = await s.from('clients').insert({ name: 'McDonalds' }).select('id').single()
      must('client', made)
      clientId = (made.data as { id: string }).id
    }
    localSql(`insert into public.timesheet_clients (client_id) values ('${clientId}') on conflict (client_id) do nothing;`)

    for (const person of PEOPLE) {
      const { user, email, name } = person
      const u = await s.auth.admin.createUser({ id: user, email, password, email_confirm: true })
      if (u.error) throw new Error(`createUser(${email}): ${u.error.message}`)
      const roles = person === SUPERVISOR ? ['supervisor'] : ['sa']
      // A fresh accessibility report: without one the app sends every page of theirs to that form first.
      const profile = { id: user, email, full_name: name, roles, status: 'active', last_accessibility_at: new Date().toISOString() }
      must(`profile(${email})`, await s.from('profiles').upsert(profile, { onConflict: 'id' }))
    }

    const store = (id: string, name: string) => ({
      id, name, status: 'operational', client_id: clientId, area: 'NCR', city: 'Sample City', store_type: 'company', start_date: '2025-01-01',
      duty_ds_start: '07:00', duty_ds_end: '19:00', duty_ns_start: '19:00', duty_ns_end: '07:00',
    })
    const north = 'E2E Timesheet North'
    const south = 'E2E Timesheet South'
    must('stores', await s.from('detachments').insert([store(NORTH_ID, north), store(SOUTH_ID, south)]))

    const sa = (p: typeof SA_ONE) => ({ id: p.employee, employee_type: 'sa', full_name: p.name, user_id: p.user, status: 'on_duty' })
    must('SAs', await s.from('employees').insert([sa(SA_ONE), sa(SA_TWO), sa(HEAD)]))
    const guard = (g: { id: string; name: string }, storeId: string) => ({
      id: g.id, employee_type: 'guard', full_name: g.name, detachment_id: storeId, status: 'on_duty', start_date: '2025-02-01',
    })
    must('guards', await s.from('employees').insert([guard(ANA, NORTH_ID), guard(BEN, NORTH_ID), guard(CAL, SOUTH_ID)]))
    must('roster links', await s.from('detachment_supervisors').insert([
      { detachment_id: NORTH_ID, employee_id: SA_ONE.employee, position: 'Security Assistant' },
      { detachment_id: SOUTH_ID, employee_id: SA_TWO.employee, position: 'Security Assistant' },
    ]))
    must('head grant', await s.from('sa_client_heads').insert({ employee_id: HEAD.employee, client_id: clientId }))

    const order = (storeId: string, posts: number) => ({
      detachment_id: storeId, request_type: 'increase', shift: 'day', post_type: 'permanent', start_date: '2025-01-01', hours_per_day: 12,
      ...Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].flatMap((d) => [[`${d}_ds_count`, posts], [`${d}_ns_count`, 0]])),
    })
    must('orders', await s.from('idof_entries').insert([order(NORTH_ID, 2), order(SOUTH_ID, 1)]))

    // Ana: every date but `half`, which comes from sound-offs. Ben: nothing on the two dates to fill, and at SOUTH on the two-store date.
    must('records', await s.from('dtr_entries').insert([
      ...dates.filter((d) => d !== day.half).map((d) => record(ANA.id, NORTH_ID, d)),
      ...dates.filter((d) => d !== day.fillOne && d !== day.fillTwo).map((d) =>
        d === day.rounded ? record(BEN.id, NORTH_ID, d, '19:24', 12.4) : record(BEN.id, d === day.twoStores ? SOUTH_ID : NORTH_ID, d)),
    ]))
    must('Start sound-off', await s.from('guard_soundoffs').insert(soundoff('start', '07:00')))

    return {
      half,
      dates,
      day,
      north: { id: NORTH_ID, name: north },
      south: { id: SOUTH_ID, name: south },
      saOne: { name: SA_ONE.name, employeeId: SA_ONE.employee },
      ana: ANA,
      ben: BEN,
      cal: CAL,
      /** The End of the half day arrives: the database completes that day's record, now 12 hours. */
      lateEnd: async (): Promise<void> => {
        must('End sound-off', await s.from('guard_soundoffs').insert(soundoff('end', '19:00')))
      },
      cleanup: purge,
    }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also did not finish) ${(c as Error).message}`) }
    throw e
  }
}
