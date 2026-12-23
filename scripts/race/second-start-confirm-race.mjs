#!/usr/bin/env node
// EW #313: a confirmation that commits while a guard's second own Start is in flight is kept, and the Start is refused with day_already_ended.
//
// WHY THIS EXISTS. pgTAP runs in one transaction, so it cannot show a commit landing between the refusal check and the erase. Two psql sessions can: A confirms the guard's DTR cell and holds the
// transaction ~4 s; B (the guard's session, with the replace-day confirmation header) files the second Start meanwhile. guard_soundoffs_replace_day must WAIT for A and then read the confirmation.
// A check made without locks sees the cell unconfirmed, erases the day, and the rebuild deletes the confirmed cell.
//   1 race     A confirms while B is in flight -> day_already_ended, the cell still confirmed, End and Start still live
//   2 control  no confirmation, same call -> the Start is accepted (proves the arm can pass)
//
// Not a vitest file and nothing runs it in CI. Needs a PRIVATE local stack (the dedicated eaglewatch-pipeline one).
// USAGE: SECOND_START_RACE_DB_URL=postgresql://postgres:postgres@127.0.0.1:<dbport>/postgres node scripts/race/second-start-confirm-race.mjs
//   PSQL_BIN  psql binary (default /opt/homebrew/opt/libpq/bin/psql)
// Synthetic data only: every id carries a RANDOM per-run 8-hex prefix and the cleanup deletes only the ids this run built. Exit 0 only when both fixtures print PASS.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { checkDbUrl } from './lib/race-guard.mjs'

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
function session(sql) {
  const child = spawn(PSQL, ARGS, { env: ENV })
  let err = ''
  child.stderr.on('data', (d) => { err += d })
  const done = new Promise((res) => child.on('close', (status) => res({ status, err })))
  child.stdin.end(sql)
  return done
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms))

// one guard with a DS Start and an End filed 5 minutes ago by the guard's own login; returns the confirmation token the app would send
function seed(n) {
  psql(`insert into auth.users (id, email, aud, role) values ('${USER(n)}', 'race-${RUN}-${n}@race.invalid', 'authenticated', 'authenticated');
    update public.profiles set roles = array['guard'], status = 'active' where id = '${USER(n)}';
    insert into public.employees (id, employee_type, full_name, guard_code) values ('${GUARD(n)}', 'guard', 'Race Guard ${n}', 'RACE-${RUN}-${n}');
    insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values ('${GUARD(n)}', '${USER(n)}', '${DET}', 'DS', 'start', now() - interval '8 hours');
    insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values ('${GUARD(n)}', '${USER(n)}', '${DET}', 'DS', 'end', now() - interval '5 minutes', 8);
    update public.employees set user_id = '${USER(n)}' where id = '${GUARD(n)}';
    -- linked AFTER the rows exist, so they were derived as filed on behalf; they are the guard's own filing, so say so
    update public.guard_soundoffs set filed_on_behalf = false where guard_id = '${GUARD(n)}';`)
  return psql(`select e.id || ',' || s.id || '@' || md5(coalesce(e.hours_rendered::text, '') || '|' || coalesce(extract(epoch from e.updated_at)::text, ''))
    from public.guard_soundoffs e join public.guard_soundoffs s on s.guard_id = e.guard_id and s.type = 'start' where e.guard_id = '${GUARD(n)}' and e.type = 'end';`)
}
const secondStart = (n, token) => session(`begin;
  select set_config('request.jwt.claims', '{"sub":"${USER(n)}","role":"authenticated"}', true);
  select set_config('request.headers', '{"x-ew-replace-day":"${token}"}', true);
  set local role authenticated;
  insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values ('${GUARD(n)}', '${USER(n)}', '${DET}', 'DS', 'start', now());
  commit;`)
const state = (n) => psql(`select (select count(*) from public.dtr_entries where guard_id = '${GUARD(n)}' and confirmed_at is not null) || '|'
  || (select count(*) from public.guard_soundoffs where guard_id = '${GUARD(n)}' and deleted_at is null);`)

let failed = 0
const report = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); if (!ok) failed += 1 }
try {
  psql(`insert into public.detachments (id, name, area, city, start_date) values ('${DET}', 'Race Detachment ${RUN}', 'NCR', 'Race City', '2025-01-01');`)

  const token = seed(1)
  const confirm = session(`begin;
    update public.dtr_entries set confirmed_at = now(), confirmed_by = '${USER(1)}' where guard_id = '${GUARD(1)}';
    select pg_sleep(4);
    commit;`)
  await sleep(1500)
  const [a, b] = await Promise.all([confirm, secondStart(1, token)])
  if (a.status !== 0) throw new Error(`the confirmation session failed: ${a.err.trim().slice(0, 500)}`)
  const after = state(1)
  report('race', b.status !== 0 && b.err.includes('day_already_ended') && after === '1|2',
    `second Start ${b.status === 0 ? 'accepted' : `refused (${b.err.trim().split('\n')[0].replace(/^.*ERROR:\s*/, '')})`}; confirmed cells|live rows = ${after} (want 1|2)`)

  const c = await secondStart(2, seed(2))
  report('control', c.status === 0, c.status === 0 ? 'second Start accepted' : c.err.trim().split('\n')[0])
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
