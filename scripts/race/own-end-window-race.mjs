#!/usr/bin/env node
// EW #3342 (Codex plan ask): edit_guard_soundoff_locked reads the guard's own 30-minute End window with clock_timestamp() AFTER the guard lock
// (and the row / report locks) are granted, not from now() (the transaction start) and not before the locks.
//
// WHY THIS EXISTS. pgTAP runs in one transaction, so it cannot show a lock WAIT that crosses the cutoff. Two sessions can: session A (psql) takes
// the guard advisory lock the RPC takes first and holds it ~4 s; session B (the app's own call, through supabase-js) edits the guard's own End
// (the fixture's window closes ~3 s after the fixture is built) and must WAIT for A, then answer `end_locked` with the row unchanged. A window judged
// from now() / the transaction start (~1 s in, still inside the window) or before the lock would answer `ok` and write the change.
//   1 race     own End whose window closes ~3 s after seeding; A holds the guard lock ~4 s; B's own-report hours change -> end_locked, hours unchanged
//   2 control  own End filed 29 min ago, no lock held, same call -> ok, hours written (proves the arm can pass)
//
// Not a vitest file (vitest.no-network.ts blocks loopback ports) and nothing runs it in CI. Needs a PRIVATE local stack (the dedicated eaglewatch-pipeline one).
// USAGE (all three required; refuses a non-loopback URL or the shared stack's ports):
//   OWN_END_RACE_DB_URL=postgresql://postgres:postgres@127.0.0.1:<dbport>/postgres \
//   OWN_END_RACE_API_URL=http://127.0.0.1:<apiport> \
//   OWN_END_RACE_SERVICE_ROLE_KEY=<service role key of THAT stack, from `supabase status --workdir .verify/supabase-workdir -o env`> \
//   node scripts/race/own-end-window-race.mjs
//   PSQL_BIN  psql binary (default /opt/homebrew/opt/libpq/bin/psql)
// Synthetic data only: every id carries a RANDOM per-run 8-hex prefix and the cleanup deletes only the EXACT ids this run built. Exit 0 only when both fixtures print PASS.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { register } from 'node:module'
import { checkDbUrl } from './lib/race-guard.mjs'

const DB_URL = process.env.OWN_END_RACE_DB_URL
const API_URL = process.env.OWN_END_RACE_API_URL
const KEY = process.env.OWN_END_RACE_SERVICE_ROLE_KEY
const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/libpq/bin/psql'

const die = (msg) => { console.error(`own-end-window-race: ${msg}`); process.exit(2) }
if (!DB_URL || !API_URL || !KEY) die('set OWN_END_RACE_DB_URL, OWN_END_RACE_API_URL and OWN_END_RACE_SERVICE_ROLE_KEY (see the header)')
const dbCheck = checkDbUrl(DB_URL)
if (!dbCheck.ok) die(`OWN_END_RACE_DB_URL refused: ${dbCheck.reason}`)
let apiUrl
try { apiUrl = new URL(API_URL) } catch { die('OWN_END_RACE_API_URL is not a URL') }
if (!['127.0.0.1', 'localhost'].includes(apiUrl.hostname)) die('OWN_END_RACE_API_URL must be 127.0.0.1 / localhost')
if (['55321', '54321'].includes(apiUrl.port)) die(`API port ${apiUrl.port} is a shared stack's; use a private stack`)

register('./lib/ts-resolve-hook.mjs', import.meta.url)
const { createClient } = await import('@supabase/supabase-js')
const edit = await import('@/lib/soundoff/edit-lock')
const lw = await import('@/lib/soundoff/locked-write')
const admin = createClient(API_URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } })

const RUN = randomBytes(4).toString('hex')
const uuid = (kind, n) => `${RUN}-0000-4000-a000-${kind}${String(n).padStart(8, '0')}`.slice(0, 36) // pii-ok: synthetic uuid tail (a random run prefix + fixed nibbles), not an id number
const GUARD_U = (n) => uuid('0001', n) // one login per fixture (an account holds one employee record)
const GUARD = (n) => uuid('0002', n)
const SO = (n) => uuid('0003', n)
const DET = uuid('0004', 1)
const seeded = { users: [], guards: [], soundoffs: [], det: false }

function psql(sql) {
  const r = spawnSync(PSQL, [DB_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-f', '-'], { input: sql, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`)
  return r.stdout.trim()
}
const lit = (ids) => ids.map((id) => `'${id}'`).join(', ')
const cleanup = () => [
  seeded.guards.length ? `delete from public.dtr_entries where guard_id in (${lit(seeded.guards)});` : '',
  seeded.soundoffs.length ? `delete from public.guard_soundoffs where id in (${lit(seeded.soundoffs)});` : '',
  seeded.guards.length ? `delete from public.employees where id in (${lit(seeded.guards)});` : '',
  seeded.det ? `delete from public.detachments where id = '${DET}';` : '',
  seeded.users.length ? `delete from auth.users where id in (${lit(seeded.users)});` : '',
].filter(Boolean).join('\n  ')

// One guard per fixture: a DS Start 8 h before an End at `endAtSql` (a SQL expression, evaluated by the database clock), both filed by the guard's login.
// The employee is linked to that login AFTER the rows exist (the own-filing triggers judge a login-linked guard's rows).
function seedGuardWithEnd(n, endAtSql) {
  psql(`insert into auth.users (id, email, aud, role) values ('${GUARD_U(n)}', 'race-${RUN}-${n}@race.invalid', 'authenticated', 'authenticated');`)
  seeded.users.push(GUARD_U(n))
  psql(`update public.profiles set roles = array['guard'], status = 'active' where id = '${GUARD_U(n)}';`)
  psql(`insert into public.employees (id, employee_type, full_name, guard_code) values ('${GUARD(n)}', 'guard', 'Race Guard ${n}', 'RACE-${RUN}-${n}');`)
  seeded.guards.push(GUARD(n))
  psql(`insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
    select '${SO(n * 2)}', '${GUARD(n)}', '${GUARD_U(n)}', '${DET}', 'DS', 'start', t - interval '8 hours', null from (select ${endAtSql} as t) x;
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
    select '${SO(n * 2 + 1)}', '${GUARD(n)}', '${GUARD_U(n)}', '${DET}', 'DS', 'end', t, 8 from (select ${endAtSql} as t) x;`)
  seeded.soundoffs.push(SO(n * 2), SO(n * 2 + 1))
  // linked AFTER the rows exist, so the rows were derived as filed on behalf; they are the guard's own filing, so say so
  psql(`update public.employees set user_id = '${GUARD_U(n)}' where id = '${GUARD(n)}';
  update public.guard_soundoffs set filed_on_behalf = false where id in ('${SO(n * 2)}', '${SO(n * 2 + 1)}');`)
}
const hoursOf = (id) => psql(`select hours_rendered::text from public.guard_soundoffs where id = '${id}'`)

// the app's side, as editGuardSoundoffLocked builds it: a material hours change of the guard's own End, right own-report
async function ownHoursEdit(id, hours, actor) {
  const live = await lw.readLiveRow(admin, id)
  if (live.kind !== 'row') throw new Error(`fixture row ${id} is not live: ${live.kind}`)
  const rows = await edit.loadGuardStartEndRows(admin, live.row.guard_id, live.row.submitted_at)
  if (!rows) throw new Error('loadGuardStartEndRows returned null')
  const judged = await lw.editJudgement(admin, rows, live.row)
  if (!judged) throw new Error('editJudgement returned null')
  const out = await lw.editGuardSoundoffLocked(admin, {
    actorId: actor, right: 'own-report', row: live.row, rows, cells: judged.cells, dates: judged.dates, unconfirmDate: null,
    patch: { shift: 'DS', detachment_id: DET, hours_rendered: hours },
  })
  return out.status === 'ok' ? 'ok' : `${out.status}: ${JSON.stringify(out.error ?? '')}`
}

// session A: begin, take the guard advisory lock the RPC takes first, report it, hold it, commit
function holdGuardLock(guardId, seconds) {
  const p = spawn(PSQL, [DB_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-At'], { env: { PATH: process.env.PATH ?? '' } })
  let out = ''
  const locked = new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => { out += d; if (out.includes('locked')) resolve() })
    p.on('error', reject)
    p.on('close', (code) => reject(new Error(`session A ended before locking (exit ${code})`)))
  })
  const done = new Promise((resolve) => p.on('close', resolve))
  p.stdin.write(`begin; select pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:${guardId}', 0)); select 'locked'; select pg_sleep(${seconds}); commit;\n`)
  p.stdin.end()
  return { locked, done }
}

const results = []
const report = (name, pass, detail) => { results.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${detail}`) }

try {
  psql(`insert into public.detachments (id, name, area, city, start_date, batch_id) values ('${DET}', 'Race Window Det', 'NCR', 'Race City', '2025-01-01', null);`)
  seeded.det = true

  // 1 race: the window closes ~3 s after seeding; A holds the guard lock ~4 s; B must wait, then be refused
  seedGuardWithEnd(1, "clock_timestamp() - interval '30 minutes' + interval '3 seconds'")
  try {
    const a = holdGuardLock(GUARD(1), 4)
    await a.locked
    const startedAt = Date.now()
    const got = await ownHoursEdit(SO(3), 9, GUARD_U(1))
    const waitedMs = Date.now() - startedAt
    await a.done
    const hours = hoursOf(SO(3))
    report('1 race (window closes while B waits for A) -> end_locked, hours unchanged', got.startsWith('end_locked') && hours === '8.00' && waitedMs >= 2000,
      `${got}, hours ${hours}, B waited ${waitedMs} ms${got.startsWith('end_locked') ? '' : ' (want end_locked)'}`)
  } catch (e) { report('1 race', false, `threw ${e instanceof Error ? e.message : e}`) }

  // 2 control: 29 minutes after filing, no lock held, same call -> ok and written
  seedGuardWithEnd(2, "clock_timestamp() - interval '29 minutes'")
  try {
    const got = await ownHoursEdit(SO(5), 9, GUARD_U(2))
    const hours = hoursOf(SO(5))
    report('2 control (29 min, no lock) -> ok, hours written', got === 'ok' && hours === '9.00', `${got}, hours ${hours}`)
  } catch (e) { report('2 control', false, `threw ${e instanceof Error ? e.message : e}`) }
} finally {
  try { psql(cleanup()) } catch (e) { console.error(`cleanup failed: ${e instanceof Error ? e.message : e}`); results.push(false) }
}

const failed = results.filter((r) => !r).length
console.log(failed === 0 && results.length === 2 ? `ALL ${results.length} PASS` : `${failed} FAILED of ${results.length} ran (2 planned)`)
process.exit(failed === 0 && results.length === 2 ? 0 : 1)
