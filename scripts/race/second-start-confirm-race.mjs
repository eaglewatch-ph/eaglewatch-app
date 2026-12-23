#!/usr/bin/env node
// EW #313: a confirmation that commits while a guard's second own Start is in flight is kept, and the Start is refused with day_already_ended.
//
// WHY THIS EXISTS. pgTAP runs in one transaction, so it cannot show a commit landing between the refusal check and the erase. Two psql sessions can: A confirms the guard's DTR cell and stays in that
// transaction; B (the guard's session, with the replace-day confirmation header) then files the second Start. guard_soundoffs_replace_day must WAIT for A and then read the confirmation. The script sends
// A's commit only after pg_blocking_pids shows B blocked by A (waiting at most ~20 s): elapsed time would also count a B that merely started late and read an already committed confirmation.
// A check made without locks sees the cell unconfirmed, erases the day, and the rebuild deletes the confirmed cell.
//   1 race     A confirms while B is in flight -> B is seen blocked by A, then day_already_ended, the cell still confirmed, End and Start still live
//   2 control  no confirmation, same call -> the Start is accepted and the earlier Start and End are soft-deleted (proves the arm can pass)
//
// Not a vitest file and nothing runs it in CI. Needs a PRIVATE local stack (the dedicated eaglewatch-pipeline one) that carries the isolated-stack marker of lib/race-guard.mjs; `supabase db reset` removes it, so mark it again with:
//   SUPABASE_DB_URL=<that stack's URL> node scripts/race/option-lists-rename-race.mjs --mark-isolated=<project_id>
// All fixture rows share one Manila day, so the script refuses to run in the last two minutes before Manila midnight.
// USAGE: SECOND_START_RACE_DB_URL=postgresql://postgres:postgres@127.0.0.1:<dbport>/postgres node scripts/race/second-start-confirm-race.mjs
//   PSQL_BIN  psql binary (default /opt/homebrew/opt/libpq/bin/psql)
// Synthetic data only: every id carries a RANDOM per-run 8-hex prefix and the cleanup deletes only the ids this run built. Exit 0 only when both fixtures print PASS.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { checkDbUrl, evaluateMarker, MARKER_EXISTS_SQL, MARKER_READ_SQL } from './lib/race-guard.mjs'

const DB_URL = process.env.SECOND_START_RACE_DB_URL
const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/libpq/bin/psql'

const die = (msg) => { console.error(`second-start-confirm-race: ${msg}`); process.exit(2) }
if (!DB_URL) die('set SECOND_START_RACE_DB_URL (see the header)')
const dbCheck = checkDbUrl(DB_URL)
if (!dbCheck.ok) die(`SECOND_START_RACE_DB_URL refused: ${dbCheck.reason}`)

const RUN = randomBytes(4).toString('hex')
const uuid = (kind, n) => `${RUN}-0000-4000-a000-${kind}${String(n).padStart(8, '0')}`.slice(0, 36) // pii-ok: synthetic uuid tail (a random run prefix + fixed nibbles), not an id number
const USER = (n) => uuid('0001', n)
const GUARD = (n) => uuid('0002', n)
const DET = uuid('0004', 1)
const ARGS = [DB_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-f', '-']
const ENV = { PATH: process.env.PATH ?? '' }

function psql(sql) {
  const r = spawnSync(PSQL, ARGS, { input: sql, encoding: 'utf8', env: ENV })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`)
  return r.stdout.trim()
}
function session(sql, onOut = () => {}) {
  const child = spawn(PSQL, ARGS, { env: ENV })
  let err = ''
  child.stdout.on('data', onOut)
  child.stderr.on('data', (d) => { err += d })
  child.stdin.on('error', () => {}) // a session that already exited: its status and stderr say why
  const done = new Promise((res) => child.on('close', (status) => res({ status, err })))
  child.stdin.write(`${sql}\n`)
  return { done, end: (tail) => child.stdin.end(tail) }
}

// session A: confirm the guard's cell and report its backend pid (the row locks are held from here), then stay in the transaction until `release` sends the commit. Resolves once A has reported.
async function holdConfirmation(n) {
  let out = ''
  let reported
  const locked = new Promise((res) => { reported = res })
  const a = session(`begin;
    update public.dtr_entries set confirmed_at = now(), confirmed_by = '${USER(n)}' where guard_id = '${GUARD(n)}';
    select 'locked ' || pg_backend_pid();`, (d) => { out += d; const m = /locked (\d+)\n/.exec(out); if (m) reported(Number(m[1])) })
  const pid = await Promise.race([locked, a.done.then(({ status, err }) => { throw new Error(`the confirmation session ended before locking (exit ${status}): ${err.trim().slice(0, 500)}`) })])
  return { pid, release: () => { a.end('commit;\n'); return a.done } }
}
// true once this run's B session is seen blocked by backend `pid`; false when B exits first or after 20 s
const B_NAME = `race-b-${RUN}`
async function seenBlockedBy(pid, exited) {
  for (const until = Date.now() + 20000; Date.now() < until && !exited();) {
    if (psql(`select count(*) from pg_stat_activity where application_name = '${B_NAME}' and ${pid} = any(pg_blocking_pids(pid));`) !== '0') return true
    await new Promise((res) => setTimeout(res, 100))
  }
  return false
}

// The PRIMARY gate, before any write: the database must carry the isolated-stack marker of a stack that is not the shared one.
const marked = psql(MARKER_EXISTS_SQL)
const marker = evaluateMarker({ exists: marked, projectIds: marked === 't' ? psql(MARKER_READ_SQL).split('\n').filter(Boolean) : [] })
if (!marker.ok) die(`REFUSING to run: ${marker.reason}`)
// the second Start is filed at now(), so a run that could cross Manila midnight cannot keep the fixture on one work date
if (Number(psql(`select extract(epoch from (now() at time zone 'Asia/Manila')::time)::int;`)) > 86400 - 120) die('REFUSING to run: less than two minutes before Manila midnight; run it again after midnight')

// the earlier Start (up to 8 h ago) and End (up to 5 min ago), both on today's Manila date whatever the hour
const FIRST_START = `greatest(date_trunc('day', now() at time zone 'Asia/Manila') at time zone 'Asia/Manila', now() - interval '8 hours')`
const FIRST_END = `greatest(now() - interval '5 minutes', ${FIRST_START} + (now() - ${FIRST_START}) / 2)`

// one guard with a DS Start and an End filed today by the guard's own login; returns the confirmation token the app would send
function seed(n) {
  psql(`insert into auth.users (id, email, aud, role) values ('${USER(n)}', 'race-${RUN}-${n}@race.invalid', 'authenticated', 'authenticated');
    update public.profiles set roles = array['guard'], status = 'active' where id = '${USER(n)}';
    insert into public.employees (id, employee_type, full_name, guard_code) values ('${GUARD(n)}', 'guard', 'Race Guard ${n}', 'RACE-${RUN}-${n}');
    insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values ('${GUARD(n)}', '${USER(n)}', '${DET}', 'DS', 'start', ${FIRST_START});
    insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values ('${GUARD(n)}', '${USER(n)}', '${DET}', 'DS', 'end', ${FIRST_END}, 8);
    update public.employees set user_id = '${USER(n)}' where id = '${GUARD(n)}';
    -- linked AFTER the rows exist, so they were derived as filed on behalf; they are the guard's own filing, so say so
    update public.guard_soundoffs set filed_on_behalf = false where guard_id = '${GUARD(n)}';`)
  return psql(`select e.id || ',' || s.id || '@' || md5(coalesce(e.hours_rendered::text, '') || '|' || coalesce(extract(epoch from e.updated_at)::text, ''))
    from public.guard_soundoffs e join public.guard_soundoffs s on s.guard_id = e.guard_id and s.type = 'start' where e.guard_id = '${GUARD(n)}' and e.type = 'end';`)
}
function secondStart(n, token) {
  const b = session(`set application_name = '${B_NAME}';
  begin;
  select set_config('request.jwt.claims', '{"sub":"${USER(n)}","role":"authenticated"}', true);
  select set_config('request.headers', '{"x-ew-replace-day":"${token}"}', true);
  set local role authenticated;
  insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values ('${GUARD(n)}', '${USER(n)}', '${DET}', 'DS', 'start', now());
  commit;`)
  b.end()
  return b.done
}
// confirmed cells | live sound-off types | soft-deleted sound-off types
const state = (n) => psql(`select (select count(*) from public.dtr_entries where guard_id = '${GUARD(n)}' and confirmed_at is not null) || '|'
  || (select coalesce(string_agg(type, ',' order by submitted_at) filter (where deleted_at is null), '') || '|'
          || coalesce(string_agg(type, ',' order by submitted_at) filter (where deleted_at is not null), '')
        from public.guard_soundoffs where guard_id = '${GUARD(n)}');`)

let failed = 0
const report = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); if (!ok) failed += 1 }
try {
  psql(`insert into public.detachments (id, name, area, city, start_date) values ('${DET}', 'Race Detachment ${RUN}', 'NCR', 'Race City', '2025-01-01');`)

  const token = seed(1)
  const confirm = await holdConfirmation(1)
  let blocked = false, second, a, b
  try {
    let exited = false
    second = secondStart(1, token).finally(() => { exited = true })
    blocked = await seenBlockedBy(confirm.pid, () => exited)
  } finally { // also on a throw: commit A and let both sessions end before the cleanup
    a = await confirm.release()
    b = await second
  }
  if (a.status !== 0) throw new Error(`the confirmation session failed: ${a.err.trim().slice(0, 500)}`)
  const after = state(1)
  report('race', blocked && b.status !== 0 && b.err.includes('day_already_ended') && after === '1|start,end|',
    `second Start ${blocked ? 'seen blocked by the confirmation' : 'NEVER seen blocked by the confirmation'}, then ${b.status === 0 ? 'accepted' : `refused (${b.err.trim().split('\n')[0].replace(/^.*ERROR:\s*/, '')})`}; confirmed|live|deleted = ${after} (want 1|start,end|)`)

  const c = await secondStart(2, seed(2))
  const replaced = state(2)
  report('control', c.status === 0 && replaced === '0|start|start,end',
    `second Start ${c.status === 0 ? 'accepted' : `refused (${c.err.trim().split('\n')[0]})`}; confirmed|live|deleted = ${replaced} (want 0|start|start,end)`)
} finally {
  const guards = `'${GUARD(1)}', '${GUARD(2)}'`
  psql(`delete from public.dtr_entries where guard_id in (${guards});
    delete from public.guard_soundoffs where guard_id in (${guards});
    delete from public.dtr_entries where guard_id in (${guards});
    delete from public.employees where id in (${guards});
    delete from public.detachments where id = '${DET}';
    delete from auth.users where id in ('${USER(1)}', '${USER(2)}');`)
}
process.exit(failed ? 1 : 0)
