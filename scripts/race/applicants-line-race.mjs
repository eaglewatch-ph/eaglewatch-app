#!/usr/bin/env node
// Applicants line (migration 20270405100000_applicants_line.sql): every writer takes ONE advisory lock and reads the clock only after it has it.
//
// WHY THIS EXISTS. pgTAP runs in one transaction, so it cannot show two people at once. Here session A holds the line's lock while the others
// queue behind it (checked in pg_locks, so an arm that never overlapped fails), then lets go.
//   1 call next: tables 1 and 2 -> two different numbers; table 1 twice -> one ok, one table_busy
//   2 the same sign-up sent twice -> one applicant, one number, both phones work
//   3 twenty sign-ups -> numbers 1 to 20, no gap, no error
//   5 a sign-up waits for the lock across 23:55 -> closed, no visit
//   4 a new room code, then a sign-up with the old one -> the sign-up, running second, is refused
// Each arm is also run once without the overlap (control), so a pass means something.
//
// Not a vitest file and nothing runs it in CI. Needs a PRIVATE local stack (the dedicated eaglewatch-pipeline one) reset with this branch.
// It holds the machine-wide "db-eaglewatch" lock that `scripts/verify` uses, so no verify can reset the stack under it.
// USAGE (refuses a non-loopback URL or the shared stack's ports):
//   APPLICANTS_RACE_DB_URL=postgresql://postgres:postgres@127.0.0.1:<dbport>/postgres node scripts/race/applicants-line-race.mjs
//   PSQL_BIN  psql binary (default /opt/homebrew/opt/libpq/bin/psql)
// It replaces public._applicant_clock() for the run: only this run's own connections (by application_name) see the fixed instant, everyone
// else gets the real time. The real function is put back at the end, also after a failure.
// It refuses to start from 23:45 to midnight Manila: a nightly close (23:55) waiting on the same lock would disturb the overlap arms.
// Synthetic data only: every name carries a random per-run tag and the cleanup removes only what this run built.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { withLock } from '../pipeline/lib/locks.mjs'
import { checkDbUrl } from './lib/race-guard.mjs'

const DB_URL = process.env.APPLICANTS_RACE_DB_URL
const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/libpq/bin/psql'
const die = (msg) => { console.error(`applicants-line-race: ${msg}`); process.exit(2) }
if (!DB_URL) die('set APPLICANTS_RACE_DB_URL (see the header)')
const dbCheck = checkDbUrl(DB_URL)
if (!dbCheck.ok) die(`APPLICANTS_RACE_DB_URL refused: ${dbCheck.reason}`)

const RUN = randomBytes(4).toString('hex')
const HR = `${RUN}-0000-4000-a000-000000000001` // pii-ok: synthetic uuid tail (a random run prefix + fixed nibbles), not an id number
const LAST = `Race${RUN}`
const DAY = '2031-03-03' // far from any real row, so numbers start at 1
const MIDDAY = `${DAY} 12:00:00+08`
const CODE = '4321'
const PSQL_ARGS = [DB_URL, '-X', '-v', 'ON_ERROR_STOP=1', '-q', '-At']
const APP = `race-${RUN}` // the replaced clock gives the fixed instant to this application_name only
const ENV = { PATH: process.env.PATH ?? '', PGAPPNAME: APP }

function psql(sql) {
  const r = spawnSync(PSQL, [...PSQL_ARGS, '-f', '-'], { input: sql, encoding: 'utf8', env: ENV })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.error?.message || r.stdout).trim().slice(0, 500)}`)
  return r.stdout.trim()
}

// one call in its own session and transaction; resolves to the parsed answer, rejects on any database error (a deadlock included)
function session(sql) {
  return new Promise((resolve, reject) => {
    const p = spawn(PSQL, [...PSQL_ARGS, '-f', '-'], { env: ENV })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('error', reject)
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim().slice(0, 500)))
      try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { reject(new Error(`no JSON answer: ${out.trim().slice(0, 200)}`)) }
    })
    p.stdin.end(sql)
  })
}

const asHr = (call) => `begin; set local role authenticated; set local request.jwt.claims = '{"sub":"${HR}","role":"authenticated"}';\nselect ${call};\ncommit;`
const asServer = (call) => `begin; set local role service_role; set local request.jwt.claims = '{"role":"service_role"}';\nselect ${call};\ncommit;`
const signUp = (first, n, token, code = CODE) =>
  asServer(`public.applicant_register('${first}', '${LAST}', '0900${String(n).padStart(7, '0')}', 'security_guard', 'synthetic-v1', '${code}', '${RUN}-${token}')`)
const callNext = (table) => asHr(`public.applicant_call_next(${table})`)
const newCode = (rev) => asHr(`public.applicant_line_settings_save(${rev}, 9, false, true)`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waiting = () => Number(psql("select count(*) from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database());"))

// Session A takes the line's lock, the calls queue behind it IN ORDER (each is seen waiting before the next starts), `meanwhile` runs, A lets go.
async function overlapped(calls, meanwhile = () => {}) {
  const a = spawn(PSQL, PSQL_ARGS, { env: ENV })
  let out = ''
  const locked = new Promise((resolve, reject) => {
    a.stdout.on('data', (d) => { out += d; if (out.includes('locked')) resolve() })
    a.on('error', reject)
    a.on('close', (code) => reject(new Error(`session A ended before locking (exit ${code})`)))
  })
  const closed = new Promise((resolve) => a.on('close', resolve))
  a.stdin.write("begin; select pg_advisory_xact_lock(hashtextextended('applicants_line', 0)); select 'locked';\n")
  await locked
  const running = []
  try {
    for (const call of calls) {
      const p = session(call)
      p.catch(() => {}) // awaited below; this only keeps an early failure from being "unhandled"
      running.push(p)
      const deadline = Date.now() + 30_000
      while (waiting() < running.length) {
        if (Date.now() > deadline) throw new Error(`call ${running.length} of ${calls.length} never waited for the lock`)
        await sleep(50)
      }
    }
    meanwhile()
  } finally {
    a.stdin.end('commit;\n')
    await closed
  }
  return Promise.all(running)
}
async function inTurn(calls) {
  const out = []
  for (const call of calls) out.push(await session(call))
  return out
}

const setClock = (at) => psql(`update public._applicants_race_clock set at = '${at}';`)
const removeRunPeople = () => psql(`delete from public.applicants where name_key like '%|race${RUN}';`)
// every arm starts from an empty line, midday, and the known code
function fresh() {
  removeRunPeople()
  setClock(MIDDAY)
  psql(`update public.applicant_line_settings set code = '${CODE}', code_day = '${DAY}', paused = false, table_count = 9;`)
}
const count = (sql) => Number(psql(sql))
const visitsToday = () => count(`select count(*) from public.applicant_visits where visit_date = '${DAY}';`)
const numbersToday = () => psql(`select coalesce(string_agg(number::text, ',' order by number), '') from public.applicant_visits where visit_date = '${DAY}';`)
const peopleOfRun = () => count(`select count(*) from public.applicants where name_key like '%|race${RUN}';`)
const stateOf = async (token) => session(asServer(`public.applicant_line_state('${RUN}-${token}')`))

const results = []
const report = (name, pass, detail) => { results.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${detail}`) }
async function arm(name, body) {
  try {
    for (const [mode, run] of [['control', inTurn], ['overlap', overlapped]]) {
      fresh()
      const { pass, detail } = await body(run)
      report(`${name} (${mode})`, pass, detail)
    }
  } catch (e) { report(name, false, `threw ${e instanceof Error ? e.message : e}`) }
}

async function main() {
  if (psql("select (clock_timestamp() at time zone 'Asia/Manila')::time >= '23:45';") === 't') die('it is past 23:45 in Manila and the nightly close runs at 23:55: run this after midnight')
  if (psql("select to_regprocedure('public.applicant_call_next(integer)') is not null;") !== 't') die('this stack has no applicants line: reset it with this branch first')
  if (psql("select to_regclass('public._applicants_race_clock') is not null;") === 't') die('public._applicants_race_clock exists: an earlier run did not clean up; reset the stack')
  const realClock = psql("select pg_get_functiondef('public._applicant_clock()'::regprocedure);")
  const settings = psql("select format('code = %L, code_day = %L, paused = %L, table_count = %L, rev = %L', code, code_day, paused, table_count, rev) from public.applicant_line_settings;")
  try {
    psql(`create table public._applicants_race_clock (at timestamptz not null);
      alter table public._applicants_race_clock enable row level security;
      insert into public._applicants_race_clock values ('${MIDDAY}');
      create or replace function public._applicant_clock() returns timestamptz language sql volatile security definer set search_path = ''
      as $f$ select case when current_setting('application_name', true) = '${APP}' then (select at from public._applicants_race_clock) else clock_timestamp() end $f$;
      insert into auth.users (id, email, aud, role) values ('${HR}', 'race-${RUN}@race.invalid', 'authenticated', 'authenticated');
      update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = '${HR}';`)
    if (psql(`select public._applicant_clock() = '${MIDDAY}'::timestamptz;`) !== 't') {
      console.error('applicants-line-race: this run does not see its own fixed clock (is application_name overridden?)')
      results.push(false)
      return
    }

    await arm('1a call next at tables 1 and 2 -> two numbers', async (run) => {
      await inTurn([signUp('Uno', 1, 'a'), signUp('Dos', 2, 'b')])
      const got = await run([callNext(1), callNext(2)])
      return { pass: got.every((g) => g.result === 'ok') && got[0].number !== got[1].number, detail: got.map((g) => `${g.result} ${g.number ?? ''}`).join(' | ') }
    })
    await arm('1b call next twice at table 1 -> one ok, one table_busy', async (run) => {
      await inTurn([signUp('Uno', 1, 'a'), signUp('Dos', 2, 'b')])
      const got = await run([callNext(1), callNext(1)])
      const kinds = got.map((g) => g.result).sort().join(',')
      return { pass: kinds === 'ok,table_busy', detail: got.map((g) => `${g.result} ${g.number ?? ''}`).join(' | ') }
    })
    await arm('2 the same sign-up twice -> one applicant, one number', async (run) => {
      const got = await run([signUp('Twice', 1, 'one'), signUp('Twice', 1, 'two')])
      const phones = await inTurn([asServer(`public.applicant_line_state('${RUN}-one')`), asServer(`public.applicant_line_state('${RUN}-two')`)])
      const pass = got.every((g) => g.result === 'ok') && got[0].number === got[1].number && peopleOfRun() === 1 && visitsToday() === 1
        && phones.every((s) => s.kind === 'in_line' && s.number === got[0].number)
      return { pass, detail: `${got.map((g) => `${g.result} ${g.number}`).join(' | ')}, applicants ${peopleOfRun()}, visits ${visitsToday()}, phones ${phones.map((s) => `${s.kind} ${s.number}`).join(' | ')}` }
    })
    await arm('3 twenty sign-ups -> numbers 1 to 20', async (run) => {
      const got = await run(Array.from({ length: 20 }, (_, i) => signUp(`P${i}`, 100 + i, `p${i}`)))
      const want = Array.from({ length: 20 }, (_, i) => i + 1).join(',')
      const ok = got.filter((g) => g.result === 'ok').length
      return { pass: ok === 20 && numbersToday() === want, detail: `${ok} ok, numbers ${numbersToday()}` }
    })

    // 5: the control runs at midday; the overlapped run moves the clock past the cutoff while the sign-up waits
    try {
      fresh()
      const control = await session(signUp('Late', 1, 'c'))
      report('5 sign-up at midday (control)', control.result === 'ok' && visitsToday() === 1, `${control.result}, visits ${visitsToday()}`)
      fresh()
      const [got] = await overlapped([signUp('Late', 1, 'o')], () => setClock(`${DAY} 23:55:00+08`))
      report('5 sign-up waits across 23:55 -> closed, no visit (overlap)', got.result === 'closed' && visitsToday() === 0 && peopleOfRun() === 0,
        `${got.result}, visits ${visitsToday()}, applicants ${peopleOfRun()}`)
    } catch (e) { report('5', false, `threw ${e instanceof Error ? e.message : e}`) }

    // 4: control = the old code works while nothing changes; overlap = the new code is queued first
    try {
      fresh()
      const control = await session(signUp('Old', 1, 'c'))
      report('4 sign-up with the current code (control)', control.result === 'ok', control.result)
      fresh()
      const [saved, got] = await overlapped([newCode(count('select rev from public.applicant_line_settings;')), signUp('Old', 1, 'o')])
      report('4 new code, then a sign-up with the old one -> refused (overlap)', saved.result === 'ok' && saved.code !== CODE && got.result === 'wrong_code' && visitsToday() === 0,
        `save ${saved.result} (code changed: ${saved.code !== CODE}), sign-up ${got.result}, visits ${visitsToday()}`)
    } catch (e) { report('4', false, `threw ${e instanceof Error ? e.message : e}`) }
  } finally {
    // each step on its own: the real clock must come back even if another cleanup fails
    for (const [what, sql] of [
      ['the real clock', `${realClock};`],
      ['the race clock table', 'drop table if exists public._applicants_race_clock;'],
      ['the people of this run', `delete from public.applicants where name_key like '%|race${RUN}';`],
      ['the settings', `update public.applicant_line_settings set ${settings};`],
      ['the HR login', `delete from auth.users where id = '${HR}';`],
    ]) {
      try { psql(sql) } catch (e) { console.error(`cleanup of ${what} failed: ${e instanceof Error ? e.message : e}`); results.push(false) }
    }
  }
}

await withLock('db-eaglewatch', main, {
  waitMs: 8 * 60_000,
  onWait: (owner, waitedMs) => { if (waitedMs % 30_000 < 1_000) console.log(`waiting for the db-eaglewatch lock (pid ${owner?.pid ?? '?'})`) },
})

const PLANNED = 12
const failed = results.filter((r) => !r).length
const clean = failed === 0 && results.length === PLANNED
console.log(clean ? `ALL ${results.length} PASS` : `${failed} FAILED of ${results.length} ran (${PLANNED} planned)`)
process.exit(clean ? 0 : 1)
