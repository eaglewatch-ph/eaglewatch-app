#!/usr/bin/env node
// Two-session race proofs for the managed option lists (migration 20261006160000).
//
// WHY THIS EXISTS. The SQL arms (scripts/sql-arms/20261006160000-option-lists.mjs) run in ONE session, so they
// can prove a lock is taken but never that the lock makes two overlapping transactions come out right. Each
// scenario here drives real, overlapping `psql` sessions against a local stack and asserts the outcome.
//
//   1  rename vs an in-flight writer        the rename waits for the writer and rewrites its row
//   2  store-type delete vs an assignment   ON DELETE RESTRICT refuses; the assignment survives
//   3  two lists renamed at once            no deadlock (the ONE list key); run for employees AND detachments
//   4  two undos of one change at once      the second is refused as already undone
//   5  timing of a large merge              measurement with pass marks (only with --timing)
//   6  FK merge in flight vs undo           the undo is refused (undo_blocked); newest-first still works
//   7  FK merge vs an ordinary reassignment  no deadlock: a single-statement child reassignment completes while
//                                           the merge waits on another row (the merge locks the PARENTS FOR NO
//                                           KEY UPDATE, which does not conflict with the FK check's KEY SHARE)
//   8  disable in flight vs an FK merge     a target turned off (uncommitted) while the merge waits on its row lock:
//                                           once that commits the merge is refused (merge_target_inactive); nothing
//                                           moves, the source stays, no journal row (20261028150000)
//
// The schedules of 3, 4, 5, 6, 7 and 8 are driven by LOCK STATE, never by sleeps: every session is a psql child with
// stdin kept open (one statement fed at a time, application_name race_<X>), and an observer connection polls
// pg_locks / pg_stat_activity every 50 ms (10 s timeout per wait). A sleep-based schedule lets one cascade
// finish before the other starts and passes under the broken protocol too.
//
// SELF-CONTAINED. The script creates its own fixture rows (an auth user, employees, detachments, stores, store
// types, non-conforming-tag labels, sound-offs; every name starts with "Race") and removes them at the end, so
// it needs no seed data. It DELETES rows, so it has NO default database and several independent guards, in the
// order they run (the logic of 1, 3 and 5 is in scripts/race/lib/race-guard.mjs, unit-tested in
// scripts/__tests__/option-lists-race-guard.test.ts):
//   1  SUPABASE_DB_URL is REQUIRED and must point at 127.0.0.1 / localhost, e.g.
//        SUPABASE_DB_URL=postgresql://postgres:postgres@127.0.0.1:55722/postgres
//      It may not redirect libpq elsewhere (?host= / hostaddr / service / passfile, comma host lists, unix
//      sockets); the PG* env vars that do the same are stripped. The shared e2e stack's ports (55321/55322)
//      are refused. These are SECOND-LAYER checks: they read the URL, and a URL cannot say which stack it is.
//   2  After connecting, the server's own address must be loopback, private-range or a socket. Docker-published
//      stacks report a container IP (192.168.x / 172.x), so private addresses MUST be accepted, which also means
//      this check cannot tell the isolated stack from the shared one (or from any other container on this
//      machine): it only rules out public hosts.
//   3  THE PRIMARY GATE, the isolated-stack marker. The database must contain public._race_isolated, a one-row
//      table that an operator put there on purpose (see --mark-isolated below). No marker, no run: exit 2 with
//      the command that fixes it. A private-range address alone is therefore never enough. It is a table and
//      not COMMENT ON DATABASE because on the local Supabase stack the "postgres" database is owned by
//      supabase_admin, so the postgres role cannot comment on it, but it has CREATE on schema public (on PG15+ that
//      schema is owned by pg_database_owner, not by postgres; CREATE is what the marker table needs). The table is
//      RLS-enabled and revoked from anon/authenticated/PUBLIC. A marker naming the shared project (e2e-ci) is
//      refused as well.
//   4  --i-know-this-is-shared skips the shared-port refusal AND the marker requirement (a loud warning is
//      printed). Never use it against a stack someone else is using.
//
// AFTER `supabase db reset`. A reset recreates the database, which drops public._race_isolated. The script then
// FAILS CLOSED: the next run exits 2 and prints the one command to run again. Re-mark after every reset (it is
// idempotent), including the resets the --per-list-locks / --fk-* bite runs below ask for.
//
// STOPPING. Ctrl-C / SIGTERM kills the psql sessions, then removes the Race fixtures (best effort, bounded to
// 8 s; RACE_INTERRUPT_CLEANUP_MS overrides the bound, for tests) and exits 130. A second Ctrl-C exits at once; the
// next run's pre-run cleanup removes whatever was left. A signal that arrives before the guards above have
// passed never sends any DELETE. If a scenario's own cleanup fails, the run STOPS ("ran N of M (aborted after
// cleanup failure)", exit 1) rather than run the next scenario on stale fixtures.
//
// USAGE (every command below needs SUPABASE_DB_URL set, as above)
//   node scripts/race/option-lists-rename-race.mjs --mark-isolated=<project_id>
//        ONE-TIME per database (and again after each `supabase db reset`): write the marker. <project_id> is the
//        isolated stack's project_id from its supabase/config.toml (e.g. managed-combobox). Refuses the shared
//        ports and the shared project id (e2e-ci); runs no scenario. Needs no other flag.
//   node scripts/race/option-lists-rename-race.mjs                 scenarios 1, 2, 3 (x2), 4, 6 (x2), 7 (x2), 8
//   node scripts/race/option-lists-rename-race.mjs --self-test     check the guards themselves (no database needed)
//   node scripts/race/option-lists-rename-race.mjs --timing        scenario 5 only (clones rows; about a minute)
//   node scripts/race/option-lists-rename-race.mjs --per-list-locks
//        BITE for scenario 3: re-binds the locks to one key PER LIST first (the broken protocol) and runs
//        scenario 3 only. Both runs must FAIL (40P01 in exactly one session each).
//        Restore with `supabase db reset` afterwards (then --mark-isolated again).
//   node scripts/race/option-lists-rename-race.mjs --fk-merge-lock=none|late
//        BITE for scenario 6: re-creates nct_label_merge / store_type_merge without the list lock (none) or
//        with it moved to just before the journal INSERT (late), and runs scenario 6 only. Both lists must
//        FAIL. Restore with `supabase db reset` afterwards (then --mark-isolated again).
//   node scripts/race/option-lists-rename-race.mjs --fk-parent-lock=update
//        BITE for scenario 7: re-creates nct_label_merge / store_type_merge locking the parent rows FOR UPDATE
//        (the pre-fix lock) and runs scenario 7 only. Both lists must FAIL (the reassignment waits on the merge
//        and the pair deadlocks, 40P01 in exactly one session). Restore with `supabase db reset` afterwards
//        (then --mark-isolated again).
//   --only=1,3,6   narrow the plan the other flags select to those scenario ids (it never widens it: --only=5
//                  without --timing is an empty plan and exits 2; unknown ids exit 2)
//   --fail-cleanup-after=<id>   TEST-ONLY: make the cleanup after the first run of scenario <id> fail, to prove the
//                  run stops there. Never needed for a real run.
//   PSQL_BIN       psql binary (default /opt/homebrew/opt/libpq/bin/psql)
//
// Exit code 0 only when every planned scenario ran and printed PASS (2 = refused to start / bad arguments).

import { spawn, spawnSync } from 'node:child_process';
import {
  checkDbUrl, REDIRECT_ENV, checkProjectId, markerSql, evaluateMarker, MARKER_EXISTS_SQL, MARKER_READ_SQL,
  runPlan, describeRun, createInterruptHandler, INTERRUPT_EXIT_CODE,
} from './lib/race-guard.mjs';

const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/libpq/bin/psql';
const args = process.argv.slice(2);
const flag = (n) => args.find((a) => a === n || a.startsWith(n + '='));

if (flag('--self-test')) {
  const good = ['postgresql://postgres:postgres@127.0.0.1:55722/postgres', 'postgres://u:p@localhost:5432/db', 'postgresql://u@[::1]:55722/db?sslmode=disable'];
  const bad = [
    ['host param', 'postgresql://u:p@127.0.0.1:55722/db?host=db.example.com'],
    ['HOST param, any case', 'postgresql://u:p@127.0.0.1:55722/db?HOST=db.example.com'],
    ['hostaddr param', 'postgresql://u:p@127.0.0.1:55722/db?hostaddr=10.1.2.3'],
    ['service param', 'postgresql://u:p@127.0.0.1:55722/db?service=prod'],
    ['passfile param', 'postgresql://u:p@127.0.0.1:55722/db?passfile=/tmp/x'],
    ['comma host list', 'postgresql://u:p@127.0.0.1,db.example.com:55722/db'],
    ['comma port list', 'postgresql://u:p@127.0.0.1:55722,5432/db'],
    ['remote host', 'postgresql://u:p@db.example.com:5432/db'],
    ['no host (unix socket / PGHOST)', 'postgresql://u:p@/db'],
    ['encoded unix socket path', 'postgresql://u:p@%2Fvar%2Frun%2Fpostgresql/db'],
    ['not a URL', 'host=db.example.com dbname=x'],
    ['wrong scheme', 'mysql://u:p@127.0.0.1/db'],
    ['dbname is a connection string', 'postgresql://u:p@127.0.0.1:55722/postgresql%3A%2F%2Fdb.example.com%2Fx'],
    ['shared stack port', 'postgresql://postgres:postgres@127.0.0.1:55322/postgres'],
    ['shared stack port 55321 via localhost', 'postgresql://postgres:postgres@localhost:55321/postgres'],
  ];
  const fails = [];
  for (const g of good) { const r = checkDbUrl(g); if (!r.ok) fails.push(`should accept ${g}: ${r.reason}`); }
  for (const [name, b] of bad) {
    const r = checkDbUrl(b);
    if (r.ok) fails.push(`should refuse (${name}): ${b}`);
    else console.log(`  refused (${name}): ${r.reason}`);
  }
  if (!checkDbUrl('postgresql://postgres:postgres@127.0.0.1:55322/postgres', { allowShared: true }).ok) fails.push('--i-know-this-is-shared should allow 55322');
  // marker verdicts: missing / empty / duplicated / shared / malformed are refused, one good row is allowed
  const markerBad = [
    ['marker table missing', { exists: 'f', projectIds: [] }],
    ['marker table empty', { exists: 't', projectIds: [] }],
    ['two marker rows', { exists: 't', projectIds: ['a', 'b'] }],
    ['marker names the shared project', { exists: 't', projectIds: ['e2e-ci'] }],
    ['malformed marker project id', { exists: 't', projectIds: ["x'; --"] }],
  ];
  for (const [name, m] of markerBad) {
    const r = evaluateMarker(m);
    if (r.ok) fails.push(`marker should be refused (${name})`);
    else console.log(`  refused (marker: ${name})`);
  }
  const markerOk = evaluateMarker({ exists: 't', projectIds: ['managed-combobox'] });
  if (!markerOk.ok || markerOk.projectId !== 'managed-combobox') fails.push('a single well-formed marker should be allowed');
  if (checkProjectId('e2e-ci').ok || !checkProjectId('managed-combobox').ok) fails.push('project id check: e2e-ci refused, managed-combobox allowed');
  // fail-fast: a failed cleanup after scenario 2 of 3 must stop the loop
  const seen = [];
  const rp = await runPlan([{ id: '1' }, { id: '2' }, { id: '3' }], async (s) => { seen.push(s.id); return { recorded: true, cleanupOk: s.id !== '2' }; });
  if (seen.join() !== '1,2' || describeRun(rp) !== 'ran 2 of 3 (aborted after cleanup failure)') fails.push(`fail-fast loop ran ${seen.join()}: ${describeRun(rp)}`);
  if (fails.length) { for (const m of fails) console.error('SELF-TEST FAIL: ' + m); process.exit(1); }
  console.log(`self-test ok (${good.length} urls accepted, ${bad.length} refused; ${markerBad.length} marker cases refused, 1 allowed; fail-fast loop)`);
  process.exit(0);
}

const DB_URL = process.env.SUPABASE_DB_URL;
if (!DB_URL) {
  console.error('SUPABASE_DB_URL is required — point it at an ISOLATED local stack (e.g. postgresql://postgres:postgres@127.0.0.1:55722/postgres). This script deletes rows.');
  process.exit(2);
}
{
  const g = checkDbUrl(DB_URL, { allowShared: !!flag('--i-know-this-is-shared') });
  if (!g.ok) {
    console.error(`REFUSING to run: SUPABASE_DB_URL: ${g.reason}. This script writes and deletes rows, and only talks to a local, isolated database.`);
    process.exit(2);
  }
}
const TIMING = !!flag('--timing');
const PER_LIST = !!flag('--per-list-locks');
const FK_MODE = (flag('--fk-merge-lock') ?? '').split('=')[1] ?? null;
const ONLY = (flag('--only') ?? '').split('=')[1]?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
if (flag('--only') && (!ONLY || ONLY.length === 0)) {
  console.error('--only needs scenario ids, e.g. --only=1,3');
  process.exit(2);
}
if (FK_MODE && !['none', 'late'].includes(FK_MODE)) {
  console.error('--fk-merge-lock must be none or late');
  process.exit(2);
}
const PARENT_LOCK = (flag('--fk-parent-lock') ?? '').split('=')[1] ?? null;
if (flag('--fk-parent-lock') && PARENT_LOCK !== 'update') {
  console.error('--fk-parent-lock must be update');
  process.exit(2);
}

const MARK = flag('--mark-isolated');
const MARK_ID = MARK ? (MARK.split('=')[1] ?? '') : null;
const SHARED_OK = !!flag('--i-know-this-is-shared');
if (MARK) {
  const v = checkProjectId(MARK_ID, { allowShared: SHARED_OK });
  if (!v.ok) { console.error(`--mark-isolated=<project_id>: ${v.reason}`); process.exit(2); }
  if (TIMING || PER_LIST || FK_MODE || PARENT_LOCK || ONLY || flag('--fail-cleanup-after')) {
    console.error('--mark-isolated runs no scenario and takes no other scenario flag');
    process.exit(2);
  }
}
const FAIL_CLEANUP_AFTER = (flag('--fail-cleanup-after') ?? '').split('=')[1] ?? null;
if (flag('--fail-cleanup-after') && !FAIL_CLEANUP_AFTER) {
  console.error('--fail-cleanup-after needs a scenario id');
  process.exit(2);
}

const BASE_ENV = { ...process.env, PGCLIENTENCODING: 'UTF8' };
for (const k of REDIRECT_ENV) delete BASE_ENV[k];
const PSQL_ARGS = ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', DB_URL];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ── admin SQL: a one-shot psql per call (setup, assertions, cleanup) ─────────
function sql(text) {
  // After an interrupt nothing else may touch the database: the interrupt handler owns the one cleanup.
  if (interrupt.interrupted) throw new Error('interrupted');
  const r = spawnSync(PSQL, PSQL_ARGS, { input: text, encoding: 'utf8', env: { ...BASE_ENV, PGAPPNAME: 'race_admin' } });
  if (r.status !== 0) throw new Error(`SQL failed (exit ${r.status}): ${(r.stderr || r.error || '').toString().trim()}\n--- SQL ---\n${text}`);
  return r.stdout.trim();
}
const one = (text) => sql(text).split('\n')[0] ?? '';
const ensureId = (list, label) => one(`SELECT id FROM public.option_list_ensure(${q(list)}, ${q(label)}, NULL);`);
const entryId = (list, label) => one(`SELECT id FROM public.option_list_values WHERE list_key = ${q(list)} AND label = ${q(label)};`);

// ── long-lived psql sessions fed one statement at a time ─────────────────────
const live = new Set();
class Sess {
  constructor(name) {
    this.name = name;
    this.out = '';
    this.err = '';
    this.code = null;
    this.exited = false;
    this.t0 = Date.now();
    this.t1 = null;
    this.proc = spawn(PSQL, PSQL_ARGS, { env: { ...BASE_ENV, PGAPPNAME: name }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (d) => { this.out += d; });
    this.proc.stderr.on('data', (d) => { this.err += d; });
    this.proc.stdin.on('error', () => { /* the session already exited (e.g. 40P01 + ON_ERROR_STOP) */ });
    this.done = new Promise((res) => this.proc.on('close', (c) => { this.code = c; this.exited = true; this.t1 = Date.now(); live.delete(this); res(c); }));
    live.add(this);
  }
  send(text) { this.proc.stdin.write(text.endsWith('\n') ? text : text + '\n'); }
  end() { try { this.proc.stdin.end(); } catch { /* already closed */ } }
  get ms() { return (this.t1 ?? Date.now()) - this.t0; }
}
async function settle(...sessions) {
  const timeout = sleep(30_000).then(() => 'timeout');
  const res = await Promise.race([Promise.all(sessions.map((s) => s.done)), timeout]);
  if (res === 'timeout') {
    const stuck = sessions.filter((s) => !s.exited).map((s) => s.name);
    killAll();
    throw new Error(`session(s) still running after 30 s: ${stuck.join(', ')}`);
  }
}
function killAll() { for (const s of [...live]) { try { s.proc.kill('SIGKILL'); } catch { /* gone */ } } }
let cleanupChild = null;
process.on('exit', () => {
  killAll();
  try { obs?.proc.kill('SIGKILL'); } catch { /* gone */ }
  try { cleanupChild?.kill('SIGKILL'); } catch { /* gone */ }
});
// The fixture cleanup for an interrupt: ASYNC (a spawnSync would block the event loop, so a second Ctrl-C could not
// be handled) and killed at the time bound, so it can neither hang the exit nor outlive it.
function cleanupAsync(timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(PSQL, PSQL_ARGS, { env: { ...BASE_ENV, PGAPPNAME: 'race_admin' }, stdio: ['pipe', 'ignore', 'pipe'] });
    cleanupChild = p;
    let err = '';
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } reject(new Error(`cleanup still running after ${timeoutMs} ms`)); }, timeoutMs);
    p.stderr.on('data', (d) => { err += d; });
    p.stdin.on('error', () => {});
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (c) => { clearTimeout(timer); if (c === 0) resolve(); else reject(new Error(`cleanup exited ${c}: ${err.trim()}`)); });
    p.stdin.end(CLEANUP_SQL);
  });
}
// Armed only once the URL, server-address and marker guards have passed (see main): before that the target is not
// yet proven isolated and an interrupt must not send it a DELETE.
let CLEANUP_ARMED = false;
const interrupt = createInterruptHandler({
  kill: () => { killAll(); try { obs?.proc.kill('SIGKILL'); } catch { /* gone */ } },
  cleanup: cleanupAsync,
  shouldCleanup: () => CLEANUP_ARMED,
  timeoutMs: Number(process.env.RACE_INTERRUPT_CLEANUP_MS) > 0 ? Number(process.env.RACE_INTERRUPT_CLEANUP_MS) : 8000,
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { interrupt.onSignal(sig); });

// ── observer: pg_stat_activity + pg_locks for the race_<X> sessions ──────────
class Observer {
  constructor() {
    this.seq = 0;
    this.buf = '';
    this.proc = spawn(PSQL, ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', DB_URL], { env: { ...BASE_ENV, PGAPPNAME: 'race_obs' }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (d) => { this.buf += d; });
    this.proc.stderr.on('data', (d) => { this.buf += `\n@@stderr ${d}\n`; });
    this.proc.stdin.on('error', () => {});
  }
  async snapshot(tables = []) {
    const id = ++this.seq;
    const list = tables.length ? tables.map(q).join(',') : q('-');
    this.buf = '';
    this.proc.stdin.write(`SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb)::text FROM (
      SELECT a.application_name AS app, a.state, a.wait_event_type AS wet, a.wait_event AS we, left(a.query, 160) AS query,
             EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND l.granted) AS adv_held,
             EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND NOT l.granted) AS adv_wait,
             coalesce((SELECT string_agg(DISTINCT l.locktype, ',') FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted), '') AS waiting_on,
             coalesce((SELECT string_agg(DISTINCT c.relname, ',') FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                        WHERE l.pid = a.pid AND l.granted AND l.locktype = 'relation' AND c.relname IN (${list})), '') AS rel
        FROM pg_stat_activity a
       WHERE a.application_name ~ '^race_[A-Z]$' AND a.backend_type = 'client backend') x;
    \\echo @@${id}@@\n`);
    const marker = `@@${id}@@`;
    const t = Date.now();
    while (!this.buf.includes(marker)) {
      if (Date.now() - t > 10_000) throw new Error('observer did not answer');
      await sleep(5);
    }
    const line = this.buf.split('\n').find((l) => l.startsWith('['));
    const rows = JSON.parse(line ?? '[]');
    return Object.fromEntries(rows.map((r) => [r.app, r]));
  }
}
let obs;
async function waitFor(pred, what, tables = [], timeoutMs = 10_000) {
  const t = Date.now();
  let snap = {};
  while (Date.now() - t < timeoutMs) {
    snap = await obs.snapshot(tables);
    const hit = pred(snap);
    if (hit) return { snap, hit };
    await sleep(50);
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting until ${what}. Last observer view: ${JSON.stringify(snap)}`);
}
const holding = (app) => (s) => s[app]?.adv_held === true;
const waiting = (app) => (s) => s[app]?.adv_wait === true;
// "idle in transaction" alone is ambiguous: a session sits in that state right after its BEGIN, before the next
// statement has arrived. Also require that the LAST statement it ran is the one we are waiting for.
const idleAfter = (app, stmt) => (s) => s[app]?.state === 'idle in transaction' && s[app].query.includes(stmt);

// ── fixtures ─────────────────────────────────────────────────────────────────
const USER = 'ba5eba11-0000-4000-8000-000000000001';
// ONE transaction: the audit trigger is switched off for part of it, and a failure (or an interrupted run)
// must roll the DISABLE back rather than leave the trigger off on the database.
const CLEANUP_SQL = `
    BEGIN;
    -- The tag audit trigger inserts a row pointing at the tag a DELETE is removing (an existing quirk of
    -- log_non_conforming_tag_audit), so the fixture tags go with the trigger switched off.
    ALTER TABLE public.non_conforming_tags DISABLE TRIGGER trg_non_conforming_tag_audit;
    DELETE FROM public.non_conforming_tag_audits WHERE tag_id IN (SELECT t.id FROM public.non_conforming_tags t JOIN public.employees e ON e.id = t.employee_id WHERE e.guard_code LIKE 'RACE-%') OR changed_by = '${USER}';
    DELETE FROM public.non_conforming_tags WHERE employee_id IN (SELECT id FROM public.employees WHERE guard_code LIKE 'RACE-%');
    ALTER TABLE public.non_conforming_tags ENABLE TRIGGER trg_non_conforming_tag_audit;
    DELETE FROM public.sa_soundoffs WHERE sa_id IN (SELECT id FROM public.employees WHERE guard_code LIKE 'RACE-%');
    DELETE FROM public.employees WHERE guard_code LIKE 'RACE-%';
    DELETE FROM public.stores WHERE name LIKE 'Race%';
    DELETE FROM public.store_types WHERE name LIKE 'Race%';
    DELETE FROM public.non_conforming_tag_labels WHERE label LIKE 'Race%';
    DELETE FROM public.detachments WHERE name LIKE 'Race%';
    DELETE FROM public.option_list_changes WHERE from_label LIKE 'Race%' OR to_label LIKE 'Race%';
    DELETE FROM public.option_list_aliases WHERE alias_norm LIKE 'race%';
    DELETE FROM public.option_list_values WHERE label LIKE 'Race%';
    DELETE FROM auth.users WHERE id = '${USER}';
    COMMIT;
  `;
function cleanup() { sql(CLEANUP_SQL); }
// A failed cleanup fails the run: leftover fixtures would poison the next one. Returns whether it succeeded, so the
// scenario loop can stop instead of running the next scenario on stale state.
let CURRENT_ID = null;
let FORCE_CLEANUP_FAIL = FAIL_CLEANUP_AFTER !== null; // --fail-cleanup-after (test-only): one simulated failure
function cleanupOrFail(withBase) {
  try {
    cleanup();
    if (withBase && FORCE_CLEANUP_FAIL && CURRENT_ID === FAIL_CLEANUP_AFTER) { FORCE_CLEANUP_FAIL = false; throw new Error(`simulated cleanup failure after scenario ${CURRENT_ID} (--fail-cleanup-after)`); }
    if (withBase) baseFixtures();
    return true;
  } catch (e) {
    console.error(`FAIL cleanup: ${e.message}`);
    FAILS.push('cleanup');
    return false;
  }
}
function baseFixtures() {
  sql(`INSERT INTO auth.users (id, email) VALUES ('${USER}', 'race-fixture@example.test') ON CONFLICT DO NOTHING;`);
}
const newEmployee = (code, city = null, religion = null) =>
  one(`INSERT INTO public.employees (employee_type, guard_code, city, religion)
       VALUES ('guard', ${q(code)}, ${city ? q(city) : 'NULL'}, ${religion ? q(religion) : 'NULL'}) RETURNING id;`);
const newDetachment = (name, city, uniformType = null) =>
  one(`INSERT INTO public.detachments (name, area, city, uniform_type)
       VALUES (${q(name)}, 'NCR', ${q(city)}, ${uniformType ? q(uniformType) : 'NULL'}) RETURNING id;`);

const FAILS = [];
const note = (t) => console.log(`     (${t})`);
let RESULTS = 0;
const result = (name, problems) => {
  RESULTS++;
  if (problems.length === 0) console.log(`PASS ${name}`);
  else { console.log(`FAIL ${name}`); for (const p of problems) console.log(`     - ${p}`); FAILS.push(name); }
};

// ── scenario 1: rename vs an in-flight writer ────────────────────────────────
async function scenario1() {
  const P = [];
  const d = newDetachment('Race Fixture D1', 'Race Makati');
  ensureId('city', 'Race Paranaque');
  ensureId('city', 'Race Parañaque');
  const A = new Sess('race_A');
  A.send(`BEGIN; UPDATE public.detachments SET city = 'Race Paranaque' WHERE id = '${d}'; SELECT pg_sleep(2); COMMIT;`);
  A.end();
  await sleep(500);
  const B = new Sess('race_B');
  B.send(`SELECT public.option_list_rename('city', (SELECT id FROM public.option_list_values WHERE list_key = 'city' AND label = 'Race Paranaque'), 'Race Parañaque', NULL);`);
  B.end();
  await settle(A, B);
  if (A.code !== 0) P.push(`session A exited ${A.code}: ${A.err.trim()}`);
  if (B.code !== 0) P.push(`session B exited ${B.code}: ${B.err.trim()}`);
  const city = one(`SELECT city FROM public.detachments WHERE id = '${d}';`);
  if (city !== 'Race Parañaque') P.push(`the in-flight writer's row ended as "${city}", expected "Race Parañaque" (the stale spelling survived the rename)`);
  note(`the rename waited ${B.ms} ms for the writer`);
  if (B.ms < 1200) P.push(`the rename took ${B.ms} ms; it should have waited for the in-flight writer (>= 1200 ms)`);
  const stale = one(`SELECT count(*) FROM public.option_list_values WHERE list_key = 'city' AND lower(label) = 'race paranaque';`);
  if (stale !== '0') P.push('an option "Race Paranaque" still exists after the rename merged it away');
  result('rename waited for the in-flight writer and rewrote its row', P);
}

// ── scenario 2: store-type assign vs delete ──────────────────────────────────
async function scenario2() {
  const P = [];
  const t = one(`INSERT INTO public.store_types (name) VALUES ('Race Type') RETURNING id;`);
  const s = one(`INSERT INTO public.stores (name, area) VALUES ('Race Fixture Store', 'NCR') RETURNING id;`);
  const A = new Sess('race_A');
  A.send(`BEGIN; UPDATE public.stores SET store_type_id = '${t}' WHERE id = '${s}'; SELECT pg_sleep(2); COMMIT;`);
  A.end();
  await sleep(500);
  const B = new Sess('race_B');
  B.send(`DELETE FROM public.store_types WHERE id = '${t}';`);
  B.end();
  await settle(A, B);
  if (A.code !== 0) P.push(`session A exited ${A.code}: ${A.err.trim()}`);
  if (B.code === 0) P.push('the delete SUCCEEDED; it must be refused while an assignment was in flight');
  if (!/violates foreign key constraint/.test(B.err)) P.push(`B's error was not a foreign-key violation: ${B.err.trim() || '(none)'}`);
  const typeOnStore = one(`SELECT coalesce(store_type_id::text, 'NULL') FROM public.stores WHERE id = '${s}';`);
  if (typeOnStore !== t) P.push(`the store's type is ${typeOnStore}, expected ${t} (an old ON DELETE SET NULL silently cleared it)`);
  if (one(`SELECT count(*) FROM public.store_types WHERE id = '${t}';`) !== '1') P.push('the store type no longer exists');
  result('store-type delete refused while an assignment was in flight', P);
}

// ── scenario 3: renames of two different lists at once must not deadlock ─────
const S3 = {
  employees: {
    a: { list: 'religion', main: 'Race Roman Catholic', alt: 'Race RC' },
    b: { list: 'city', main: 'Race Makati', alt: 'Race Makati City' },
    makeRow: (altA, altB) => ({ table: 'employees', id: newEmployee('RACE-E3', altB, altA), aCol: 'religion', bCol: 'city' }),
  },
  detachments: {
    a: { list: 'uniform_type', main: 'Race Type A', alt: 'Race TYPE-A' },
    b: { list: 'city', main: 'Race Pasig', alt: 'Race Pasig City' },
    makeRow: (altA, altB) => ({ table: 'detachments', id: newDetachment('Race Fixture D3', altB, altA), aCol: 'uniform_type', bCol: 'city' }),
  },
};
async function scenario3(kind) {
  const P = [];
  const c = S3[kind];
  for (const l of [c.a, c.b]) { ensureId(l.list, l.main); l.altId = ensureId(l.list, l.alt); }
  const row = c.makeRow(c.a.alt, c.b.alt);
  const A = new Sess('race_A');
  const B = new Sess('race_B');
  A.send(`BEGIN; SELECT public._option_list_lock('${c.a.list}');`);
  await waitFor(holding('race_A'), 'race_A holds an advisory lock');
  B.send(`BEGIN; SELECT public._option_list_lock('${c.b.list}');`);
  const { snap } = await waitFor((s) => holding('race_B')(s) || waiting('race_B')(s), 'race_B holds or waits on an advisory lock');
  const bMode = snap.race_B.adv_held ? 'HOLDING' : 'WAITING';
  // Only now start both cascades, without waiting for either: A's lines go first, B's are buffered behind its lock.
  A.send(`SELECT public.option_list_rename('${c.a.list}', '${c.a.altId}', ${q(c.a.main)}, NULL); COMMIT;`);
  B.send(`SELECT public.option_list_rename('${c.b.list}', '${c.b.altId}', ${q(c.b.main)}, NULL); COMMIT;`);
  A.end(); B.end();
  await settle(A, B);
  note(`step 2: race_B was ${bMode} its list lock; deadlocks: ${[A, B].filter((x) => /40P01/.test(x.err)).length}`);
  if (bMode !== 'WAITING') P.push(`step 2: race_B was ${bMode} its list lock; the single-key protocol makes it WAIT behind race_A (the keys differ per list)`);
  const dead = [A, B].filter((s) => /40P01|deadlock detected/.test(s.err)).map((s) => s.name);
  if (dead.length) P.push(`deadlock (40P01) reported by ${dead.join(' and ')}`);
  for (const s of [A, B]) if (s.code !== 0) P.push(`${s.name} exited ${s.code}: ${s.err.split('\n').find((l) => /ERROR/.test(l)) ?? s.err.trim()}`);
  for (const l of [c.a, c.b]) {
    if (one(`SELECT count(*) FROM public.option_list_values WHERE list_key = ${q(l.list)} AND label = ${q(l.alt)};`) !== '0') P.push(`the "${l.alt}" entry (${l.list}) still exists; its merge was not applied`);
  }
  const vals = one(`SELECT ${row.aCol} || ' | ' || ${row.bCol} FROM public.${row.table} WHERE id = '${row.id}';`);
  if (vals !== `${c.a.main} | ${c.b.main}`) P.push(`the ${row.table} row is "${vals}", expected "${c.a.main} | ${c.b.main}" (not every cascade landed)`);
  if (PER_LIST && dead.length !== 1) P.push(`BITE CHECK: expected 40P01 in exactly one session under per-list locks, saw ${dead.length}`);
  result(`cross-list renames serialised (${kind})`, P);
}
const PER_LIST_SQL = `
CREATE OR REPLACE FUNCTION public._option_list_lock(p_list_key text) RETURNS void LANGUAGE sql VOLATILE
  AS $$ SELECT pg_advisory_xact_lock(hashtext('option_list:' || p_list_key)) $$;
CREATE OR REPLACE FUNCTION public._option_list_stmt_lock() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$ DECLARE k text; BEGIN FOREACH k IN ARRAY TG_ARGV LOOP PERFORM pg_advisory_xact_lock_shared(hashtext('option_list:' || k)); END LOOP; RETURN NULL; END $$;
DROP TRIGGER option_list_lock_employees ON public.employees;
CREATE TRIGGER option_list_lock_employees BEFORE INSERT OR UPDATE OF city, religion ON public.employees
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock('city', 'religion');
DROP TRIGGER option_list_lock_detachments ON public.detachments;
CREATE TRIGGER option_list_lock_detachments BEFORE INSERT OR UPDATE OF city, uniform_type ON public.detachments
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock('city', 'uniform_type');
`;

// ── scenario 4: two undos of the same change at once ─────────────────────────
async function scenario4() {
  const P = [];
  const src = ensureId('city', 'Race4 Src');
  const change = JSON.parse(one(`SELECT public.option_list_rename('city', '${src}', 'Race4 Dst', NULL);`)).change_id;
  const A = new Sess('race_A');
  const B = new Sess('race_B');
  A.send(`BEGIN; SELECT public._option_list_lock('city');`);
  await waitFor(holding('race_A'), 'race_A holds the list lock');
  B.send(`SELECT public.option_list_undo(${change}, NULL);`);
  await waitFor(waiting('race_B'), 'race_B waits on the list lock');
  A.send(`SELECT public.option_list_undo(${change}, NULL); COMMIT;`);
  A.end(); B.end();
  await settle(A, B);
  if (A.code !== 0) P.push(`race_A (the first undo) exited ${A.code}: ${A.err.trim()}`);
  if (!/option_change_already_undone/.test(B.err)) P.push(`race_B's error should be option_change_already_undone, got: ${B.err.trim() || '(none)'}`);
  if (/option_undo_conflict/.test(B.err)) P.push('race_B failed with option_undo_conflict: it got past the already-undone check');
  const undos = one(`SELECT count(*) FROM public.option_list_changes WHERE action = 'undo' AND detail->>'undo_of' = '${change}';`);
  if (undos !== '1') P.push(`expected exactly one undo row for change ${change}, found ${undos}`);
  if (entryId('city', 'Race4 Src') !== src) P.push('the entry is not "Race4 Src" again');
  result('a second concurrent undo was refused as already undone', P);
}

// ── scenario 5: timing a large merge (only with --timing) ────────────────────
const num = (s) => Number.parseFloat(s);
async function scenario5() {
  const P = [];
  const rows = [];
  const MARK_MERGE = 2000;
  const MARK_BLOCKED = 2500;
  const src = ensureId('city', 'Race Timing Src');
  ensureId('city', 'Race Timing Dst');
  ensureId('city', 'Race Makati');
  const other = newDetachment('Race Fixture D5', 'Race Makati');
  const sa = newEmployee('RACE-E5');
  const cloneTo = (total, from) => {
    sql(`INSERT INTO public.detachments (name, area, city)
         SELECT 'Race Timing ' || g, 'NCR', 'Race Timing Src' FROM generate_series(${from + 1}, ${total}) g;`);
    sql(`INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, type, cities)
         SELECT '${sa}', '${USER}', 'on_duty', 'start', ARRAY['Race Timing Src', 'Race Makati'] FROM generate_series(1, ${Math.round((total - from) / 4)});`);
  };
  const stamp = () => 'SELECT extract(epoch FROM clock_timestamp());';
  for (const [size, from] of [[200, 0], [400, 200]]) {
    cloneTo(size, from);
    const used = one(`SELECT count(*) FROM public.detachments WHERE city = 'Race Timing Src';`);
    const soundoffs = one(`SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${sa}';`);
    if (used !== String(size)) throw new Error(`expected ${size} timing detachments on Race Timing Src, found ${used}`);
    for (let run = 1; run <= 5; run++) {
      const M = new Sess('race_M');
      M.send(`BEGIN; ${stamp()} SELECT public.option_list_rename('city', '${src}', 'Race Timing Dst', NULL); ${stamp()} ROLLBACK;`);
      M.end();
      await settle(M);
      if (M.code !== 0) throw new Error(`uncontended merge failed: ${M.err.trim()}`);
      const [t1, j, t2] = M.out.trim().split('\n');
      rows.push({ size, soundoffs, kind: 'uncontended', run, merge: Math.round((num(t2) - num(t1)) * 1000), blocked: null, affected: JSON.parse(j).affected });
    }
    for (let run = 1; run <= 5; run++) {
      const Mx = new Sess('race_M');
      Mx.send(`BEGIN; SELECT public._option_list_lock('city');`);
      await waitFor(holding('race_M'), 'race_M holds the list lock');
      const W = new Sess('race_W');
      W.send(`UPDATE public.detachments SET city = 'Race Timing Dst' WHERE id = '${other}';`);
      W.end();
      await waitFor(waiting('race_W'), 'race_W (a normal save) waits on the list lock');
      Mx.send(`${stamp()} SELECT public.option_list_rename('city', '${src}', 'Race Timing Dst', NULL); ${stamp()} ROLLBACK;`);
      Mx.end();
      await settle(Mx, W);
      if (W.code !== 0) throw new Error(`the blocked save failed: ${W.err.trim()}`);
      if (Mx.code !== 0) throw new Error(`contended merge failed: ${Mx.err.trim()}`);
      const [t1, j, t2] = Mx.out.trim().split('\n');
      rows.push({ size, soundoffs, kind: 'contended', run, merge: Math.round((num(t2) - num(t1)) * 1000), blocked: W.ms, affected: JSON.parse(j).affected });
      sql(`UPDATE public.detachments SET city = 'Race Makati' WHERE id = '${other}';`);
    }
  }
  console.log('\n  rows  sound-offs  kind         run  merge_ms  blocked_save_ms  affected');
  for (const r of rows) {
    console.log(`  ${String(r.size).padStart(4)}  ${String(r.soundoffs).padStart(10)}  ${r.kind.padEnd(11)}  ${String(r.run).padStart(3)}  ${String(r.merge).padStart(8)}  ${String(r.blocked ?? '-').padStart(15)}  ${String(r.affected).padStart(8)}`);
  }
  const at200 = rows.filter((r) => r.size === 200);
  const maxMerge = Math.max(...at200.map((r) => r.merge));
  const maxBlocked = Math.max(...at200.filter((r) => r.blocked != null).map((r) => r.blocked));
  console.log(`\n  at 200 rows: max merge_ms ${maxMerge} (mark ${MARK_MERGE}), max blocked_save_ms ${maxBlocked} (mark ${MARK_BLOCKED}); the 400-row figures are reported, not gated\n`);
  if (maxMerge > MARK_MERGE) P.push(`max merge_ms ${maxMerge} > ${MARK_MERGE}`);
  if (maxBlocked > MARK_BLOCKED) P.push(`max blocked_save_ms ${maxBlocked} > ${MARK_BLOCKED}`);
  result('merge timing within marks', P);
}

// ── scenario 6: an FK merge in flight vs undo of the older merge ─────────────
const S6 = {
  nct_label: {
    merge: 'nct_label_merge',
    tables: ['non_conforming_tag_labels', 'non_conforming_tags'],
    make() {
      sql(`INSERT INTO public.non_conforming_tag_labels (label, sort_order) VALUES ('Race6 A', 0), ('Race6 B', 0), ('Race6 C', 0);`);
      const id = (n) => one(`SELECT id FROM public.non_conforming_tag_labels WHERE label = 'Race6 ${n}';`);
      const [A, B, C] = ['A', 'B', 'C'].map(id);
      const emp = newEmployee('RACE-E6');
      const rec = one(`INSERT INTO public.non_conforming_tags (employee_id, label_id, tagged_by) VALUES ('${emp}', '${A}', '${USER}') RETURNING id;`);
      return { A, B, C, where: (x) => `SELECT count(*) FROM public.non_conforming_tags WHERE id = '${rec}' AND label_id = '${x}';`, exists: (x) => `SELECT count(*) FROM public.non_conforming_tag_labels WHERE id = '${x}';` };
    },
  },
  store_type: {
    merge: 'store_type_merge',
    tables: ['store_types', 'stores'],
    make() {
      sql(`INSERT INTO public.store_types (name) VALUES ('Race6 A'), ('Race6 B'), ('Race6 C');`);
      const id = (n) => one(`SELECT id FROM public.store_types WHERE name = 'Race6 ${n}';`);
      const [A, B, C] = ['A', 'B', 'C'].map(id);
      const rec = one(`INSERT INTO public.stores (name, area, store_type_id) VALUES ('Race6 Store', 'NCR', '${A}') RETURNING id;`);
      return { A, B, C, where: (x) => `SELECT count(*) FROM public.stores WHERE id = '${rec}' AND store_type_id = '${x}';`, exists: (x) => `SELECT count(*) FROM public.store_types WHERE id = '${x}';` };
    },
  },
};
async function patchMerges(mode) {
  for (const fn of ['nct_label_merge', 'store_type_merge']) {
    const def = sql(`SELECT pg_get_functiondef('public.${fn}(uuid,uuid,uuid)'::regprocedure);`);
    // Since the lock_timeout change the merges take the lock through the helper (a bounded wait).
    const lockLine = `PERFORM _option_list_lock('${fn === 'nct_label_merge' ? 'nct_label' : 'store_type'}');`;
    const journal = 'INSERT INTO option_list_changes';
    if (def.split(lockLine).length !== 2 || def.split(journal).length !== 2) throw new Error(`${fn}: expected exactly one list-lock line and one journal INSERT to patch`);
    let out = def.replace(lockLine, () => '');
    if (mode === 'late') out = out.replace(journal, () => `${lockLine}\n  ${journal}`);
    sql(out);
  }
}
async function scenario6(kind) {
  const P = [];
  const c = S6[kind];
  const f = c.make();
  const X = JSON.parse(one(`SELECT public.${c.merge}('${f.A}', '${f.B}', NULL);`)).change_id;
  if (one(f.where(f.B)) !== '1') throw new Error('setup: the record did not move to Race6 B');
  const H = new Sess('race_H');
  const M = new Sess('race_M');
  const U = new Sess('race_U');
  H.send(`BEGIN; SELECT public._option_list_lock('${kind}');`);
  await waitFor(holding('race_H'), 'race_H holds the list lock');
  M.send(`BEGIN; SELECT public.${c.merge}('${f.B}', '${f.C}', NULL);`);
  const m = await waitFor((s) => waiting('race_M')(s) || idleAfter('race_M', c.merge)(s), 'race_M waits on the list lock or has finished its merge', c.tables);
  const mMode = m.snap.race_M.adv_wait ? 'WAITING' : 'FINISHED-WITHOUT-WAITING';
  const mRel = m.snap.race_M.rel;
  H.send('ROLLBACK;'); H.end();
  await waitFor(idleAfter('race_M', c.merge), 'race_M has finished its merge and sits idle in transaction (not committed)', c.tables);
  U.send(`SELECT public.option_list_undo(${X}, NULL);`); U.end();
  const u = await waitFor((s) => s.race_U?.wet === 'Lock' || U.exited, 'race_U waits on a lock or has exited', c.tables);
  const uWaits = U.exited ? '(exited without waiting)' : u.snap.race_U.we;
  M.send('COMMIT;'); M.end();
  await settle(H, M, U);
  const BC = one(`SELECT max(id) FROM public.option_list_changes WHERE list_key = '${kind}' AND action = 'merge' AND source_id = '${f.B}';`);
  note(`merge ${mMode.toLowerCase()}; relation locks held while waiting: ${mRel || 'none'}; undo waited on: ${uWaits}; newer change ${BC}, older ${X}`);
  if (mMode !== 'WAITING') P.push(`the newer merge did not wait for the list lock ("merge did not wait for the list lock": it ${mMode.toLowerCase()})`);
  else if (mRel) P.push(`merge took row locks before the list lock: race_M held locks on ${mRel} while waiting`);
  if (uWaits !== 'advisory') P.push(`the undo waited on "${uWaits}", expected the advisory list lock (a transactionid wait is the row-lock shape)`);
  if (M.code !== 0) P.push(`race_M exited ${M.code}: ${M.err.trim()}`);
  if (!/option_undo_blocked/.test(U.err)) P.push(`the undo was NOT refused with option_undo_blocked (exit ${U.code}): ${U.err.trim() || '(no error)'}`);
  else if (new RegExp(`HINT:\\s+${BC}\\b`).test(U.err) === false) P.push(`option_undo_blocked HINT is not the newer merge's id ${BC}: ${U.err.trim()}`);
  if (one(`SELECT undone_at IS NULL FROM public.option_list_changes WHERE id = ${X};`) !== 't') P.push(`change ${X} was marked undone while the newer merge stands`);
  if (one(`SELECT count(*) FROM public.option_list_changes WHERE action = 'undo' AND detail->>'undo_of' = '${X}';`) !== '0') P.push(`an undo row exists for change ${X}`);
  if (one(f.exists(f.A)) !== '0') P.push('Race6 A was re-created by the refused undo');
  if (one(f.where(f.C)) !== '1') P.push('the record is not on Race6 C');
  // Newest-first still works.
  try {
    sql(`SELECT public.option_list_undo(${BC}, NULL); SELECT public.option_list_undo(${X}, NULL);`);
    if ([f.A, f.B, f.C].some((x) => one(f.exists(x)) !== '1')) P.push('after undoing newest-first, Race6 A, B and C do not all exist');
    if (one(f.where(f.A)) !== '1') P.push('after undoing newest-first the record is not back on Race6 A');
  } catch (e) {
    P.push(`undoing newest-first failed: ${String(e.message).split('\n')[0]}`);
  }
  result(`undo refused while a newer FK merge was in flight (${kind})`, P);
}

// ── scenario 7: an FK merge vs an ordinary single-statement child reassignment ──────────────────────────────
// Z and X are children of the source parent A. race_Z holds Z, so the merge (race_M), having taken the list lock
// and locked parents A and B, blocks on Z in its UPDATE … WHERE fk = A. race_S then runs ONE autocommit statement
// moving X to B: it locks X, then its FK check takes FOR KEY SHARE on B. With the parents locked FOR UPDATE that
// key-share waits on the merge while the merge (once Z is released) waits on X: a deadlock. With FOR NO KEY UPDATE
// there is no conflict, S completes at once, and the merge then skips X (it already left A).
const S7 = {
  nct_label: {
    merge: 'nct_label_merge',
    child: 'non_conforming_tags',
    fk: 'label_id',
    parent: 'non_conforming_tag_labels',
    tables: ['non_conforming_tag_labels', 'non_conforming_tags'],
    make() {
      sql(`INSERT INTO public.non_conforming_tag_labels (label, sort_order) VALUES ('Race7 A', 0), ('Race7 B', 0);`);
      const lid = (n) => one(`SELECT id FROM public.non_conforming_tag_labels WHERE label = 'Race7 ${n}';`);
      const [A, B] = ['A', 'B'].map(lid);
      const tag = (code) => one(`INSERT INTO public.non_conforming_tags (employee_id, label_id, tagged_by)
        VALUES ('${newEmployee(code)}', '${A}', '${USER}') RETURNING id;`);
      const Z = tag('RACE-E7Z');   // inserted first: the merge's heap scan reaches it before X
      const X = tag('RACE-E7X');
      return { A, B, Z, X };
    },
  },
  store_type: {
    merge: 'store_type_merge',
    child: 'stores',
    fk: 'store_type_id',
    parent: 'store_types',
    tables: ['store_types', 'stores'],
    make() {
      sql(`INSERT INTO public.store_types (name) VALUES ('Race7 A'), ('Race7 B');`);
      const tid = (n) => one(`SELECT id FROM public.store_types WHERE name = 'Race7 ${n}';`);
      const [A, B] = ['A', 'B'].map(tid);
      const store = (name) => one(`INSERT INTO public.stores (name, area, store_type_id) VALUES ('${name}', 'NCR', '${A}') RETURNING id;`);
      const Z = store('Race7 Store Z');
      const X = store('Race7 Store X');
      return { A, B, Z, X };
    },
  },
};
async function scenario7(kind) {
  const P = [];
  const c = S7[kind];
  const f = c.make();
  const Zs = new Sess('race_Z');
  const M = new Sess('race_M');
  const S = new Sess('race_S');
  const release = async () => { Zs.send('ROLLBACK;'); Zs.end(); M.send('COMMIT;'); M.end(); S.end(); await settle(Zs, M, S); };
  Zs.send(`BEGIN; SELECT 1 FROM public.${c.child} WHERE id = '${f.Z}' FOR UPDATE;`);
  await waitFor(idleAfter('race_Z', 'FOR UPDATE'), 'race_Z holds the row lock on Z', c.tables);
  M.send(`BEGIN; SELECT public.${c.merge}('${f.A}', '${f.B}', NULL);`);
  const m = await waitFor((s) => s.race_M?.adv_held === true && /transactionid/.test(s.race_M.waiting_on ?? ''),
    'race_M holds the list lock and waits on a row lock (Z)', c.tables);
  note(`merge holds the list lock and waits on a row lock; relation locks held: ${m.snap.race_M.rel || 'none'}`);
  // PRECONDITION, checked not assumed: the merge must not already hold X (else S would queue behind it for a
  // reason unrelated to the parent lock, and this scenario would prove nothing).
  if (one(`SELECT id FROM public.${c.child} WHERE id = '${f.X}' FOR UPDATE SKIP LOCKED;`) !== f.X) {
    P.push('SETUP: the merge already holds the row lock on X (its scan reached X before Z), so the scenario cannot test the parent lock; nothing was proved');
    await release();
    result(`FK merge vs an ordinary reassignment did not deadlock (${kind})`, P);
    return;
  }
  S.send(`UPDATE public.${c.child} SET ${c.fk} = '${f.B}' WHERE id = '${f.X}';`);
  S.end();
  let sFinished = true;
  try { await waitFor(() => S.exited, 'race_S finished without waiting for the merge', c.tables, 4000); } catch { sFinished = false; }
  note(sFinished ? `the reassignment finished in ${S.ms} ms while the merge was waiting` : 'the reassignment was still waiting 4 s after it started');
  if (!sFinished) P.push('the single-statement reassignment WAITED on the merge: its FK check (KEY SHARE on the target) conflicts with the merge\'s parent lock');
  await release();
  const dead = [Zs, M, S].filter((x) => /40P01|deadlock detected/.test(x.err)).map((x) => x.name);
  if (dead.length) P.push(`deadlock (40P01) reported by ${dead.join(' and ')}`);
  if (S.code !== 0) P.push(`race_S exited ${S.code}: ${S.err.split('\n').find((l) => /ERROR/.test(l)) ?? S.err.trim()}`);
  if (M.code !== 0) P.push(`race_M (the merge) exited ${M.code}: ${M.err.split('\n').find((l) => /ERROR/.test(l)) ?? M.err.trim()}`);
  const on = (id, parent) => one(`SELECT count(*) FROM public.${c.child} WHERE id = '${id}' AND ${c.fk} = '${parent}';`);
  if (on(f.X, f.B) !== '1') P.push('X is not on the target after the race');
  if (on(f.Z, f.B) !== '1') P.push('Z is not on the target after the race');
  if (one(`SELECT count(*) FROM public.${c.parent} WHERE id = '${f.A}';`) !== '0') P.push('the source parent still exists after the merge');
  const chg = (M.out.match(/"change_id":\s*(\d+)/) ?? [])[1];
  if (!chg) P.push('the merge returned no change_id (it did not commit)');
  else {
    const inJournal = (id) => one(`SELECT count(*) FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'${c.child}') r WHERE c.id = ${chg} AND r->>'id' = '${id}';`);
    if (inJournal(f.Z) !== '1') P.push('the merge journal does not list Z');
    if (inJournal(f.X) !== '0') P.push('the merge journal lists X, which had already left the source (undo would drag it back)');
    try {
      sql(`SELECT public.option_list_undo(${chg}, NULL);`);
      if (on(f.Z, f.A) !== '1') P.push('after undoing the merge Z is not back on the source');
      if (on(f.X, f.B) !== '1') P.push('after undoing the merge X is not left on the target');
    } catch (e) {
      P.push(`undoing the merge failed: ${String(e.message).split('\n')[0]}`);
    }
  }
  if (PARENT_LOCK && dead.length !== 1) P.push(`BITE CHECK: expected 40P01 in exactly one session under FOR UPDATE parent locks, saw ${dead.length}`);
  result(`FK merge vs an ordinary reassignment did not deadlock (${kind})`, P);
}
// ── scenario 8: a target turned off while an FK merge waits on its row lock ──────────────────────────────────
// race_A turns the target label off and holds that (uncommitted) UPDATE. race_B then calls nct_label_merge(source, target):
// it takes the list lock, then blocks on the target's row lock (FOR NO KEY UPDATE) behind race_A. After race_A commits, the
// merge's read of the target sees active = false and must refuse (merge_target_inactive) with nothing moved or journalled.
// The server action's own turned-off check is an earlier read; this is the window it cannot close. Bite: the pre-fix function
// (no re-read) merges onto the turned-off target.
async function scenario8() {
  const P = [];
  sql(`INSERT INTO public.non_conforming_tag_labels (label, sort_order) VALUES ('Race8 A', 0), ('Race8 B', 0);`);
  const lid = (n) => one(`SELECT id FROM public.non_conforming_tag_labels WHERE label = 'Race8 ${n}';`);
  const [src, tgt] = ['A', 'B'].map(lid);
  const tag = one(`INSERT INTO public.non_conforming_tags (employee_id, label_id, tagged_by)
    VALUES ('${newEmployee('RACE-E8')}', '${src}', '${USER}') RETURNING id;`);
  const tables = ['non_conforming_tag_labels', 'non_conforming_tags'];
  const A = new Sess('race_A');
  const B = new Sess('race_B');
  A.send(`BEGIN; UPDATE public.non_conforming_tag_labels SET active = false WHERE id = '${tgt}';`);
  await waitFor(idleAfter('race_A', 'SET active = false'), 'race_A holds its uncommitted UPDATE of the target', tables);
  B.send(`SELECT public.nct_label_merge('${src}', '${tgt}', NULL);`);
  B.end();
  const w = await waitFor((s) => s.race_B?.adv_held === true && /transactionid/.test(s.race_B.waiting_on ?? ''),
    'race_B holds the list lock and waits on a row lock (the target)', tables);
  note(`merge holds the list lock and waits on the target's row lock; relation locks held: ${w.snap.race_B.rel || 'none'}`);
  A.send('COMMIT;'); A.end();
  await settle(A, B);
  note(`the merge ended with exit ${B.code}: ${B.err.split('\n').find((l) => /ERROR/.test(l)) ?? '(no error)'}`);
  if (A.code !== 0) P.push(`race_A exited ${A.code}: ${A.err.trim()}`);
  if (!/merge_target_inactive/.test(B.err)) P.push(`the merge was NOT refused with merge_target_inactive (exit ${B.code}): ${B.err.trim() || B.out.trim() || '(no error)'}`);
  if (one(`SELECT active FROM public.non_conforming_tag_labels WHERE id = '${tgt}';`) !== 'f') P.push('the target is not turned off after race_A committed');
  if (one(`SELECT count(*) FROM public.non_conforming_tags WHERE id = '${tag}' AND label_id = '${src}';`) !== '1') P.push('the tag left the source');
  if (one(`SELECT count(*) FROM public.non_conforming_tag_labels WHERE id = '${src}';`) !== '1') P.push('the source label was deleted');
  if (one(`SELECT count(*) FROM public.option_list_changes WHERE list_key = 'nct_label' AND action = 'merge' AND from_label = 'Race8 A' AND to_label = 'Race8 B';`) !== '0') P.push('a merge journal row was written');
  result('FK merge refused when the target was turned off in flight (nct_label)', P);
}
async function patchParentLock() {
  for (const fn of ['nct_label_merge', 'store_type_merge']) {
    const def = sql(`SELECT pg_get_functiondef('public.${fn}(uuid,uuid,uuid)'::regprocedure);`);
    const needle = 'ORDER BY id FOR NO KEY UPDATE';
    if (def.split(needle).length !== 2) throw new Error(`${fn}: expected exactly one "${needle}" to patch`);
    sql(def.replace(needle, () => 'ORDER BY id FOR UPDATE'));
  }
}

// ── main ─────────────────────────────────────────────────────────────────────
const SCENARIOS = [
  { id: '1', run: scenario1 },
  { id: '2', run: scenario2 },
  { id: '3', run: () => scenario3('employees') },
  { id: '3', run: () => scenario3('detachments') },
  { id: '4', run: scenario4 },
  { id: '5', run: scenario5, timing: true },
  { id: '6', run: () => scenario6('nct_label') },
  { id: '6', run: () => scenario6('store_type') },
  { id: '7', run: () => scenario7('nct_label') },
  { id: '7', run: () => scenario7('store_type') },
  { id: '8', run: scenario8 },
];
let plan = [];
if (!MARK) {
  if (TIMING) plan = SCENARIOS.filter((s) => s.timing);
  else if (PER_LIST) plan = SCENARIOS.filter((s) => s.id === '3');
  else if (FK_MODE) plan = SCENARIOS.filter((s) => s.id === '6');
  else if (PARENT_LOCK) plan = SCENARIOS.filter((s) => s.id === '7');
  else plan = SCENARIOS.filter((s) => !s.timing);
  if (ONLY) {
    // --only NARROWS the plan the mode flags selected; it never replaces it (replacing it let --only run
    // scenarios the bite flag did not select, or none at all, and still exit 0).
    const known = new Set(SCENARIOS.map((s) => s.id));
    const unknown = ONLY.filter((id) => !known.has(id));
    if (unknown.length) {
      console.error(`--only: unknown scenario id(s) ${unknown.join(', ')} (known: ${[...known].join(', ')})`);
      process.exit(2);
    }
    plan = plan.filter((s) => ONLY.includes(s.id));
  }
  if (plan.length === 0) {
    console.error(`no scenarios selected${ONLY ? ` (--only=${ONLY.join(',')} matches nothing in this mode's plan; scenario 5 runs only with --timing)` : ''}`);
    process.exit(2);
  }
}
if (FAIL_CLEANUP_AFTER && !MARK) {
  if (!SCENARIOS.some((x) => x.id === FAIL_CLEANUP_AFTER)) { console.error(`--fail-cleanup-after: unknown scenario id ${FAIL_CLEANUP_AFTER}`); process.exit(2); }
  if (!plan.some((x) => x.id === FAIL_CLEANUP_AFTER)) { console.error(`--fail-cleanup-after=${FAIL_CLEANUP_AFTER}: scenario ${FAIL_CLEANUP_AFTER} is not in this run's plan`); process.exit(2); }
}

try {
  sql('SELECT 1;');
} catch (e) {
  console.error(`cannot reach the database at ${DB_URL}: ${e.message}`);
  process.exit(2);
}
// Second layer: ask the SERVER where it lives. A Docker-published local stack reports its container address
// (private range), a native one loopback; a public address means we are NOT on a local stack. This accepts the
// private range because it has to, so it cannot tell an isolated stack from the shared one: the marker below does.
{
  const where = one(`SELECT CASE WHEN inet_server_addr() IS NULL THEN 'ok'
    WHEN inet_server_addr() <<= ANY (ARRAY['127.0.0.0/8','::1/128','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','169.254.0.0/16','fc00::/7']::inet[]) THEN 'ok'
    ELSE host(inet_server_addr()) END;`);
  if (where !== 'ok') {
    console.error(`REFUSING to run: the connected server's own address is ${where}, not a loopback/private address. This script deletes rows.`);
    process.exit(2);
  }
}
// The PRIMARY gate: the database must carry the isolated-stack marker (see the header).
function readMarker() {
  const exists = one(MARKER_EXISTS_SQL);
  const projectIds = exists === 't' ? sql(MARKER_READ_SQL).split('\n').filter(Boolean) : [];
  return evaluateMarker({ exists, projectIds });
}
if (MARK) {
  sql(markerSql(MARK_ID));
  const m = readMarker(); // read it back: the write really landed
  if (!m.ok || m.projectId !== MARK_ID) {
    console.error(`--mark-isolated: the marker was written but reads back wrong: ${m.ok ? `project_id ${m.projectId}` : m.reason}`);
    process.exit(1);
  }
  console.log(`marked this database as an isolated race stack (project_id ${m.projectId}); it stays marked until \`supabase db reset\``);
  process.exit(0);
}
{
  const m = readMarker();
  if (SHARED_OK) {
    console.warn(`WARNING: --i-know-this-is-shared: this may be the SHARED stack. Skipping the isolated-stack marker requirement (${m.ok ? `marker present: ${m.projectId}` : 'no usable marker'}). This script DELETES rows; never point it at a stack another session is using.`);
  } else if (!m.ok) {
    console.error(`REFUSING to run: ${m.reason}`);
    process.exit(2);
  } else {
    console.log(`isolated-stack marker ok: ${m.projectId}`);
  }
}
CLEANUP_ARMED = true; // every guard has passed: from here an interrupt may clean up
obs = new Observer();
let bitePatched = false;

async function runOne(s) {
  const before = RESULTS;
  CURRENT_ID = s.id;
  try {
    if (PER_LIST && s.id === '3' && !bitePatched) { sql(PER_LIST_SQL); bitePatched = true; console.log('  (bite: option-list locks re-bound to one key PER LIST)'); }
    if (FK_MODE && s.id === '6' && !bitePatched) { await patchMerges(FK_MODE); bitePatched = true; console.log(`  (bite: FK merges re-created with the list lock "${FK_MODE}")`); }
    if (PARENT_LOCK && s.id === '7' && !bitePatched) { await patchParentLock(); bitePatched = true; console.log('  (bite: FK merges re-created locking the parent rows FOR UPDATE)'); }
    await s.run();
  } catch (e) {
    killAll();
    // After an interrupt every failure is a symptom of the kill, not a result.
    if (!interrupt.interrupted) result(`scenario ${s.id} could not complete`, [String(e.message).split('\n').slice(0, 3).join(' / ')]);
  } finally {
    killAll();
  }
  return { recorded: RESULTS > before, cleanupOk: interrupt.interrupted ? true : cleanupOrFail(true) };
}

let RUN = { ran: 0, total: plan.length, aborted: null };
try {
  cleanup();
  baseFixtures();
  RUN = await runPlan(plan, runOne, { interrupted: () => interrupt.interrupted });
} catch (e) {
  if (!interrupt.interrupted) throw e;
} finally {
  if (!interrupt.interrupted) cleanupOrFail(false);
  obs.proc.kill();
}
// The interrupt handler owns the exit (130) and the one cleanup; never let the summary below exit first.
if (interrupt.interrupted) await new Promise(() => {});
// A run that skipped scenarios (or stopped after a failed cleanup), or asked for a bite that never got applied,
// must not exit 0.
{
  const line = describeRun(RUN);
  if (line) {
    console.log(`FAIL ${line}`);
    FAILS.push(line);
  }
}
if ((PER_LIST || FK_MODE || PARENT_LOCK) && !bitePatched) {
  console.log('FAIL a bite flag was requested but never applied (no scenario reached it)');
  FAILS.push('bite flag requested but never applied');
}
if (bitePatched) console.log('  (bite flags change functions/triggers in this database: restore with `supabase db reset`, then --mark-isolated again)');
process.exit(FAILS.length ? 1 : 0);
