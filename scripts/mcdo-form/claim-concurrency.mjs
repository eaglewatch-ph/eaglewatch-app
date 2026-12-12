#!/usr/bin/env node
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// scripts/mcdo-form/claim-concurrency.mjs — real concurrent sessions against the UIR -> McDo sending RPCs
// (plan docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, Task 2 + Review Focus 1).
//
//   npm run test:mcdo-claim-races                              → last line "claim-concurrency: ALL PASS"
//   npm run test:mcdo-claim-races -- --mutate=no-skip-locked   → runs scenario 1 against a copy of mcdo_send_claim without
//        "for update skip locked"; scenario 1 must then FAIL and the last line must read "claim-concurrency: FAIL"
//
// Scenarios (each prints PASS/FAIL; exit 0 only when all pass):
//   1  two independent sessions x 200 claim attempts over 50 queued rows: every row is claimed exactly once (no double
//      claim, none lost, exactly one queued->sending event per row)
//   2  two concurrent mcdo_send_begin_attempt calls on the same `sending` row (30 rows): exactly one non-null attempt id each
//   3  begin_attempt vs a concurrent text edit by an authenticated SA (UPDATE guard_uirs.what_text, so the sync trigger
//      fires), same and opposite row order: no deadlock (40P01) and no error; every call completes
//
// Connections: parallel `docker exec -i <db container> psql` sessions (the repo has no `pg` package), the pattern of
// scripts/test-store-group-races.mjs. Target is the dedicated pipeline test DB, container supabase_db_eaglewatch-pipeline
// (override: DB_CONTAINER=<name>, must contain "pipeline"; never the shared e2e-ci stack). Its schema must already be replayed:
//   node scripts/verify.mjs --only db
// The script holds the same machine-wide lock as `verify` ("db-eaglewatch") while it runs, so nobody resets the DB under it.
// It never stops or resets the stack. Everything it creates carries fresh random UUIDs and is removed at the end (superuser,
// session_replication_role = replica, because attempt/event rows are append-only by design and block a normal delete). If
// that cleanup fails, the leftovers are synthetic rows on a disposable DB and the next `verify --only db` reset removes them.
// The mcdo_form_settings singleton and the mcdo target's approved_hash are saved first and restored at the end.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { withLock } from '../pipeline/lib/locks.mjs'

const CONTAINER = process.env.DB_CONTAINER ?? 'supabase_db_eaglewatch-pipeline'
if (!/pipeline/.test(CONTAINER) || /e2e-ci/.test(CONTAINER)) {
  console.error(`refusing DB_CONTAINER=${CONTAINER}: only a dedicated "pipeline" test database is allowed`)
  process.exit(2)
}
const mutate = process.argv.find((a) => a.startsWith('--mutate='))?.slice('--mutate='.length) ?? null
if (mutate !== null && mutate !== 'no-skip-locked') {
  console.error(`unknown --mutate value "${mutate}". usage: claim-concurrency.mjs [--mutate=no-skip-locked]`)
  process.exit(2)
}

const PSQL_ARGS = ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-qtA', '-f', '-']
function run(sql, { stopOnError = true } = {}) {
  const r = spawnSync('docker', PSQL_ARGS.concat(stopOnError ? ['-v', 'ON_ERROR_STOP=1'] : []), { input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { code: r.status, out: `${r.stdout ?? ''}`, err: `${r.stderr ?? ''}` }
}
function must(sql) {
  const r = run(sql)
  if (r.code !== 0) throw new Error(`psql failed: ${r.err.trim()}`)
  return r.out
}

// A psql session that waits at a barrier: every session prints "ready", then the script writes the workload to all of them at
// once, so the sessions really overlap. Errors do not stop a session (ON_ERROR_STOP off); they land in `err`.
function session() {
  const p = spawn('docker', PSQL_ARGS)
  const s = { out: '', err: '', closed: null }
  s.ready = new Promise((resolve) => {
    p.stdout.on('data', (d) => { s.out += d; if (s.out.includes('barrier-ready')) resolve() })
  })
  p.stderr.on('data', (d) => { s.err += d })
  s.done = new Promise((resolve) => p.on('close', (code) => { s.closed = code; resolve(s) }))
  p.stdin.write("select 'barrier-ready';\n")
  s.go = (sql) => p.stdin.end(sql)
  return s
}
async function race(workloads) {
  const ss = workloads.map(() => session())
  await Promise.all(ss.map((s) => s.ready))
  workloads.forEach((w, i) => ss[i].go(w))
  await Promise.all(ss.map((s) => s.done))
  return ss
}
const lines = (s, tag) => s.out.split('\n').filter((l) => l.startsWith(`${tag}|`)).map((l) => l.slice(tag.length + 1))

// ---- fixture ---------------------------------------------------------------------------------------------------------------
const u = () => randomUUID()
const W = {
  client: u(), det: u(), store: u(), saUser: u(), guardUser: u(), saEmp: u(), guardEmp: u(),
  owner: u(), uirs1: [], uirs2: [], uirs3: [],
}
const mkUirs = (n) => Array.from({ length: n }, () => u())
W.uirs1 = mkUirs(50); W.uirs2 = mkUirs(30); W.uirs3 = mkUirs(60)
const ALL_UIRS = [...W.uirs1, ...W.uirs2, ...W.uirs3]
const uuidList = (xs) => xs.map((x) => `'${x}'`).join(',')
const tag = `mcdo-race-${W.client.slice(0, 8)}`

const CLAIM_FN = mutate === 'no-skip-locked' ? 'public.mcdo_send_claim_mutant' : 'public.mcdo_send_claim'

let saved = null
function setup() {
  const j = must(`select 'S|' || to_jsonb(s)::text from public.mcdo_form_settings s;
                  select 'T|' || coalesce(approved_hash, '') from public.mcdo_form_targets where target = 'mcdo';`)
  saved = {
    settings: JSON.parse(j.split('\n').find((l) => l.startsWith('S|')).slice(2)),
    hash: j.split('\n').find((l) => l.startsWith('T|')).slice(2),
  }
  must(`
    insert into auth.users (id, email, aud, role) values
      ('${W.saUser}', '${tag}-sa@race.invalid', 'authenticated', 'authenticated'),
      ('${W.guardUser}', '${tag}-guard@race.invalid', 'authenticated', 'authenticated');
    update public.profiles set roles = array['sa'], status = 'active' where id = '${W.saUser}';
    update public.profiles set roles = array['guard'], status = 'active' where id = '${W.guardUser}';
    insert into public.clients (id, name) values ('${W.client}', '${tag}');
    insert into public.detachments (id, name, area, city, client_id, start_date)
      values ('${W.det}', '${tag} D1', 'NCR', 'Race City', '${W.client}', '2025-01-01');
    insert into public.stores (id, name, area, client_id, detachment_id) values ('${W.store}', '${tag} S1', 'NCR', '${W.client}', '${W.det}');
    insert into public.employees (id, employee_type, user_id) values ('${W.saEmp}', 'sa', '${W.saUser}'), ('${W.guardEmp}', 'guard', '${W.guardUser}');
    insert into public.sa_store_assignments (sa_id, store_id) values ('${W.saEmp}', '${W.store}');
    update public.mcdo_form_settings set
      mcdo_client_id = '${W.client}', new_enabled_at = null, new_enabled = true, backlog_enabled = true, backlog_paused = false,
      send_paused_at = null, ai_paused_at = null, backoff_until = null,
      lease_owner = '${W.owner}', lease_expires_at = now() + interval '1 hour';
    update public.mcdo_mapping_state set mapping_version = 1;   -- the version begin_attempt compares lives in mcdo_mapping_state (the settings column was dropped, #2248)
    update public.mcdo_form_targets set approved_hash = 'dh1' where target = 'mcdo';
    insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
      select x, '${W.guardEmp}', '${W.guardUser}', '${W.store}', '${W.det}', 'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || x
        from unnest(array[${uuidList(ALL_UIRS)}]::uuid[]) x;
  `)
  if (mutate === 'no-skip-locked') {
    const def = must(`select pg_get_functiondef('public.mcdo_send_claim(text, uuid, uuid)'::regprocedure)`).trim()
    const needle = /for update skip locked/i
    if (!needle.test(def)) throw new Error('mcdo_send_claim no longer contains "for update skip locked": update the mutation')
    must(def.replace('public.mcdo_send_claim(', 'public.mcdo_send_claim_mutant(').replace(needle, ''))
  }
}

function cleanup() {
  const r = run(`
    set session_replication_role = replica;
    drop function if exists public.mcdo_send_claim_mutant(text, uuid, uuid);
    delete from public.uir_mcdo_attempts where uir_id in (${uuidList(ALL_UIRS)});
    delete from public.uir_mcdo_send_events where uir_id in (${uuidList(ALL_UIRS)});
    delete from public.mcdo_receipts where uir_id in (${uuidList(ALL_UIRS)});
    delete from public.uir_mcdo_sends where uir_id in (${uuidList(ALL_UIRS)});
    delete from public.mcdo_trigger_errors where uir_id in (${uuidList(ALL_UIRS)});
    delete from public.guard_uirs where id in (${uuidList(ALL_UIRS)});
    delete from public.sa_store_assignments where sa_id = '${W.saEmp}';
    delete from public.employees where id in ('${W.saEmp}', '${W.guardEmp}');
    delete from public.stores where id = '${W.store}';
    delete from public.detachments where id = '${W.det}';
    ${saved === null ? '' : `
    update public.mcdo_form_settings s set
      mcdo_client_id = o.mcdo_client_id, new_enabled_at = o.new_enabled_at, new_enabled = o.new_enabled, backlog_enabled = o.backlog_enabled,
      backlog_paused = o.backlog_paused, send_paused_at = o.send_paused_at, ai_paused_at = o.ai_paused_at, backoff_until = o.backoff_until,
      lease_owner = o.lease_owner, lease_expires_at = o.lease_expires_at
      from jsonb_populate_record(null::public.mcdo_form_settings, '${JSON.stringify(saved.settings).replace(/'/g, "''")}'::jsonb) o;
    update public.mcdo_form_targets set approved_hash = nullif('${saved.hash.replace(/'/g, "''")}', '') where target = 'mcdo';`}
    update public.mcdo_mapping_state set mapping_version = 1;
    delete from public.clients where id = '${W.client}';
    delete from public.profiles where id in ('${W.saUser}', '${W.guardUser}');
    delete from auth.users where id in ('${W.saUser}', '${W.guardUser}');
  `)
  return r.code === 0 ? null : r.err.trim()
}

// ---- scenarios -------------------------------------------------------------------------------------------------------------
const results = []
function report(name, pass, detail) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
  if (detail) console.log(detail.split('\n').map((l) => `  ${l}`).join('\n'))
  results.push(pass)
}

async function scenario1() {
  const ids = W.uirs1
  must(`update public.uir_mcdo_sends set lane = 'new', state = 'queued', ready_at = now() - interval '1 minute', next_attempt_at = null,
          incident_day = date '2026-01-01' + (select i from unnest(array[${uuidList(ids)}]::uuid[]) with ordinality t(x, i) where x = uir_id)::int
        where uir_id in (${uuidList(ids)})`)
  const work = () => Array.from({ length: 200 }, () =>
    `select 'C|' || coalesce(x.uir_id::text, 'NULLROW') from ${CLAIM_FN}('new', '${W.owner}', '${u()}') x;`).join('\n')
  const ss = await race([work(), work()])
  const got = ss.flatMap((s) => lines(s, 'C'))
  const errs = ss.map((s) => s.err.trim()).filter(Boolean)
  const claimed = new Set(got)
  const dupes = got.length - claimed.size
  const nullRows = got.filter((g) => g === 'NULLROW').length
  const states = must(`select 'R|' || state || '|' || count(*) from public.uir_mcdo_sends where uir_id in (${uuidList(ids)}) group by state;
                       select 'E|' || uir_id || '|' || count(*) from public.uir_mcdo_send_events
                        where uir_id in (${uuidList(ids)}) and from_state = 'queued' and to_state = 'sending' group by uir_id;`)
  const events = states.split('\n').filter((l) => l.startsWith('E|')).map((l) => l.split('|'))
  const badEvents = events.filter((e) => e[2] !== '1').length
  const sendingRows = Number(states.split('\n').find((l) => l.startsWith('R|sending|'))?.split('|')[2] ?? 0)
  const missing = ids.filter((x) => !claimed.has(x)).length
  const pass = errs.length === 0 && dupes === 0 && nullRows === 0 && missing === 0 && claimed.size === ids.length &&
    sendingRows === ids.length && events.length === ids.length && badEvents === 0
  const split = ss.map((x) => lines(x, 'C').length).join('/')
  report('1: 2 sessions x 200 claims over 50 queued rows claim every row exactly once', pass,
    `split ${split} between the sessions; returned ${got.length} rows (${claimed.size} distinct, ${dupes} duplicates, ${nullRows} null rows), missing ${missing}, ` +
    `rows in sending ${sendingRows}/${ids.length}, queued->sending events for ${events.length} rows (${badEvents} with count != 1)` +
    (errs.length ? `\nsession errors: ${errs.join(' | ')}` : ''))
}

const BEGIN = (uir, claim) =>
  `select 'B|' || '${uir}' || '|' || coalesce(public.mcdo_send_begin_attempt('${uir}', '${W.owner}', '${claim}', 1, '{"a":"b"}'::jsonb, 'ph', 'dh1', 1, 'sh1')::text, 'null');`
function seedSending(ids, claim) {
  must(`update public.uir_mcdo_sends set lane = 'new', state = 'sending', claim_id = '${claim}', claimed_at = now(), store_hash = 'sh1',
          mapping_version = 1, input_rev = 1, ready_at = now() - interval '1 minute', next_attempt_at = null, chain_group = null
        where uir_id in (${uuidList(ids)})`)
}

async function scenario2() {
  const ids = W.uirs2
  const claim = u()
  seedSending(ids, claim)
  const work = ids.map((x) => BEGIN(x, claim)).join('\n')
  const ss = await race([work, work])
  const perRow = new Map(ids.map((x) => [x, []]))
  for (const s of ss) for (const l of lines(s, 'B')) { const [uir, v] = l.split('|'); perRow.get(uir)?.push(v) }
  const bad = ids.filter((x) => { const v = perRow.get(x); return v.length !== 2 || v.filter((y) => y !== 'null').length !== 1 })
  const attempts = must(`select count(*) from public.uir_mcdo_attempts where uir_id in (${uuidList(ids)}) and target = 'mcdo' and phase = 'dispatching'`).trim()
  const errs = ss.map((s) => s.err.trim()).filter(Boolean)
  const pass = bad.length === 0 && attempts === String(ids.length) && errs.length === 0
  report('2: two concurrent begin_attempt calls on one sending row yield exactly one attempt id', pass,
    `${bad.length} of ${ids.length} rows without exactly one non-null id; dispatching attempts ${attempts}/${ids.length}` +
    (errs.length ? `\nsession errors: ${errs.join(' | ')}` : ''))
}

// An authenticated SA edits what_text row by row, one transaction per row (the app's save), so the trigger fires as for a real SA.
const EDIT = (uir, n) => `begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"${W.saUser}","role":"authenticated"}', true);
update public.guard_uirs set what_text = 'edited ${n} by race ' where id = '${uir}';
select 'U|' || '${uir}' || '|' || (select count(*) from public.guard_uirs where id = '${uir}' and what_text = 'edited ${n} by race ');
commit;`

async function scenario3() {
  let allPass = true
  const notes = []
  for (const [k, [label, order]] of [['same row order', (xs) => xs], ['opposite row order', (xs) => [...xs].reverse()]].entries()) {
    const all = W.uirs3.slice(k * 30, k * 30 + 30)
    const claim = u()
    seedSending(all, claim)
    const begins = all.map((x) => BEGIN(x, claim)).join('\n')
    const edits = order(all).map((x, i) => EDIT(x, i)).join('\n')
    const ss = await race([begins, edits])
    const text = ss.map((s) => s.err).join('\n')
    const deadlock = /40P01|deadlock detected/i.test(text)
    const beginDone = lines(ss[0], 'B').length
    const editDone = lines(ss[1], 'U').length
    const applied = lines(ss[1], 'U').filter((l) => l.endsWith('|1')).length
    const issued = lines(ss[0], 'B').filter((l) => !l.endsWith('|null')).length
    const errs = text.trim()
    const ok = !deadlock && errs === '' && beginDone === all.length && editDone === all.length && applied === all.length
    allPass = allPass && ok
    notes.push(`${label}: begin calls completed ${beginDone}/${all.length}, edits ${editDone}/${all.length} (applied ${applied}), attempt ids issued ${issued}${deadlock ? ', DEADLOCK 40P01' : ''}${errs ? `, stderr: ${errs.slice(0, 400)}` : ''}`)
    // a row whose edit lost its claim cannot be dispatched: no row may hold two unresolved attempts
    const dup = must(`select count(*) from (select uir_id from public.uir_mcdo_attempts where uir_id in (${uuidList(all)}) and phase = 'dispatching'
                       group by uir_id having count(*) > 1) d`).trim()
    if (dup !== '0') { allPass = false; notes.push(`${label}: ${dup} rows with two dispatching attempts`) }
  }
  report('3: begin_attempt vs a concurrent SA text edit completes without deadlock (40P01) or error', allPass, notes.join('\n'))
}

// ---- main ------------------------------------------------------------------------------------------------------------------
let cleanupDone = false
function finish() {
  if (cleanupDone) return null
  cleanupDone = true
  return cleanup()
}
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 143]]) {
  process.on(sig, () => { finish(); process.exit(code) })
}
let exitCode = 1
try {
  await withLock('db-eaglewatch', async () => {
    const ping = run('select to_regclass(\'public.uir_mcdo_sends\') is not null;')
    if (ping.code !== 0 || ping.out.trim() !== 't') {
      throw new Error(`the test DB in ${CONTAINER} is not reachable or lacks the McDo migration (run: node scripts/verify.mjs --only db). ${ping.err.trim()}`)
    }
    try {
      setup()
      await scenario1()
      await scenario2()
      await scenario3()
    } finally {
      const bad = finish()
      if (bad !== null) console.log(`note: cleanup of synthetic rows failed (disposable DB; the next verify reset removes them): ${bad}`)
    }
  }, { waitMs: 30 * 60_000, pollMs: 1000 })
  exitCode = results.length === 3 && results.every(Boolean) ? 0 : 1
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
}
console.log(exitCode === 0 ? 'claim-concurrency: ALL PASS' : 'claim-concurrency: FAIL')
process.exit(exitCode)
