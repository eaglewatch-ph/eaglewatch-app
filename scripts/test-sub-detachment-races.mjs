// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// scripts/test-sub-detachment-races.mjs — two real sessions racing on main/sub-detachment links (spec §5.2 / §11
// "Concurrency"). Own throwaway container; needs only docker. The trigger under test is SLICED OUT of the migration
// (between the "2. Integrity trigger" and "3. Postcondition" markers) — never hand-copied — so this proves the shipped SQL.
//   npm run test:sub-detachment-races                   → last line "races: ALL PASS"
//   npm run test:sub-detachment-races -- --mutate=no-lock → drops the parent row's FOR UPDATE; every race must then let
//        BOTH sessions succeed (the inconsistent state the lock prevents) and the last line must read "races: FAIL"
//
// Races (one winner, one clean refusal, never both):
//   A   reciprocal links      A→B vs B→A
//   B1  link vs terminate     S→M first, then M ends        (loser: "Terminate or unlink its live sub-detachments…")
//   B2  terminate vs link     M ends first, then S→M        (loser: "A live sub-detachment needs a live main…")
// Why the lock is enough: ExecBRUpdateTriggers takes the row lock BEFORE the trigger runs, and a trigger statement takes a
// fresh READ COMMITTED snapshot, so the waiter re-reads the winner's committed row (see the migration's ORDER comment).
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'

const MIGRATION = fs.readFileSync('supabase/migrations/20261012120000_sub_detachments_schema.sql', 'utf8')
const START = '-- ── 2. Integrity trigger'
const END = '-- ── 3. Postcondition'
const mutate = process.argv.find((a) => a.startsWith('--mutate='))?.slice('--mutate='.length) ?? null
if (mutate !== null && mutate !== 'no-lock') {
  console.error(`unknown --mutate value "${mutate}". usage: test-sub-detachment-races.mjs [--mutate=no-lock]`)
  process.exit(2)
}

const a = MIGRATION.indexOf(START)
const b = MIGRATION.indexOf(END)
if (a < 0 || b < 0 || b <= a) throw new Error('could not slice the integrity trigger out of the migration (markers moved?)')
let TRIGGER_SQL = MIGRATION.slice(a, b)
const LOCKING = 'WHERE id = NEW.parent_detachment_id FOR UPDATE;'
if (TRIGGER_SQL.split(LOCKING).length !== 2) throw new Error('expected exactly one parent FOR UPDATE in the sliced trigger SQL')
if (mutate === 'no-lock') TRIGGER_SQL = TRIGGER_SQL.replace(LOCKING, 'WHERE id = NEW.parent_detachment_id;')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const I = { CLIENT: id(1), A: id(11), B: id(12), M: id(21), S: id(22) }

const FIXTURE = `
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_detachment_id uuid REFERENCES public.detachments(id) ON DELETE RESTRICT,
  client_id uuid, area text, status text NOT NULL DEFAULT 'operational', end_date date,
  is_main_office boolean NOT NULL DEFAULT false);
CREATE FUNCTION public.detachment_today_pht() RETURNS date LANGUAGE sql AS $$ SELECT current_date $$;
`
const SEED = `INSERT INTO public.detachments (id, client_id, area) VALUES
  ('${I.A}', '${I.CLIENT}', 'NCR'), ('${I.B}', '${I.CLIENT}', 'NCR'), ('${I.M}', '${I.CLIENT}', 'NCR'), ('${I.S}', '${I.CLIENT}', 'NCR');`

const C = `sdraces-${process.pid}`
const PSQL = (db) => ['exec', '-i', C, 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qtA', '-f', '-']

function run(args, input) {
  const r = spawnSync('docker', args, { input, encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}
function runAsync(sql) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const p = spawn('docker', PSQL('races'))
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { out += d })
    p.on('close', (code) => resolve({ code, out, ms: Date.now() - t0 }))
    p.stdin.end(sql)
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitReady() {
  let ok = 0
  for (let i = 0; i < 90 && ok < 2; i++) {      // the entrypoint restarts postgres once: need 2 in a row
    ok = run(['exec', C, 'psql', '-U', 'postgres', '-c', 'select 1']).code === 0 ? ok + 1 : 0
    await sleep(1000)
  }
  if (ok < 2) throw new Error('postgres never became ready')
}

function resetWorld() {
  let r = run(PSQL('postgres'), 'DROP DATABASE IF EXISTS races; CREATE DATABASE races;')
  if (r.code !== 0) throw new Error(r.out)
  r = run(PSQL('races'), FIXTURE + TRIGGER_SQL + SEED)
  if (r.code !== 0) throw new Error(r.out)
}

const assertSql = (cond, msg) => `DO $$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $$;`
// Holds in every outcome: no live sub under a terminated main, and no sub that is itself a main.
const INVARIANTS =
  assertSql(`NOT EXISTS (SELECT 1 FROM public.detachments c JOIN public.detachments p ON p.id = c.parent_detachment_id
     WHERE c.status <> 'terminated' AND p.status = 'terminated')`, 'invariant broken: a live sub sits under a terminated main') +
  assertSql(`NOT EXISTS (SELECT 1 FROM public.detachments c JOIN public.detachments p ON p.id = c.parent_detachment_id
     WHERE p.parent_detachment_id IS NOT NULL)`, 'invariant broken: a sub is itself a main (or a reciprocal link exists)')

// s1 starts, s2 starts 800ms later and must queue behind s1's row lock. `loser`: which session must be refused
// ('s2' always for the terminate/link races; 'either' for the reciprocal one) and with which message.
// minBlockedMs: the loser waited at least this long, and a third connection SAW an ungranted transactionid lock
// (a row-lock waiter) — proof the race really happened. `why` names how a failure happened, for the mutation verdict.
async function race(name, s1, s2, { loser, message, post }) {
  resetWorld()
  const p1 = runAsync(s1)
  await sleep(800)   // let s1 reach its lock before s2 starts
  const p2 = runAsync(s2)
  let sawWaiter = false
  for (let i = 0; i < 10 && !sawWaiter; i++) {
    await sleep(150)
    const poll = await runAsync(`SELECT count(*) FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted;`)
    const n = poll.out.trim()   // a failed psql poll (error text, non-zero exit) must never read as "waiter seen"
    sawWaiter = poll.code === 0 && /^\d+$/.test(n) && Number(n) > 0
  }
  const [r1, r2] = await Promise.all([p1, p2])
  const failed = [r1, r2].filter((r) => r.code !== 0)
  let why = 'ok'
  if (failed.length === 0) why = 'both-succeeded'
  else if (failed.length === 2) why = 'both-failed'
  else if (loser === 's2' && r2.code === 0) why = 'wrong-loser'
  else if (!message.test(failed[0].out)) why = 'wrong-message'
  else if (loser === 's2' && !(r2.ms >= 1000 && sawWaiter)) why = 'never-blocked'
  let postOut = ''
  if (why === 'ok') {
    const p = run(PSQL('races'), INVARIANTS + post)
    if (p.code !== 0) { why = 'post-check'; postOut = p.out }
  } else {
    // still show whether the data ended up inconsistent
    const p = run(PSQL('races'), INVARIANTS)
    postOut = p.code === 0 ? '(invariants held)' : p.out
  }
  const pass = why === 'ok'
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
  if (!pass) {
    console.log(`  why: ${why}\n  s1 exit ${r1.code} (${r1.ms}ms): ${r1.out.trim()}\n  s2 exit ${r2.code} (${r2.ms}ms): ${r2.out.trim()}${sawWaiter ? '' : '\n  → no session was ever seen waiting on a row lock'}\n  post: ${postOut.trim()}`)
  }
  return { pass, why }
}

const tx = (body) => `BEGIN; ${body} COMMIT;`
const results = []
// try/finally does not run on a signal: remove the container explicitly, then exit with the 128+n code.
const cleanup = () => spawnSync('docker', ['rm', '-f', '-v', C], { stdio: 'ignore' }) // -v: also drop postgres's anonymous data volume (else ~65 MB leaks per run)
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 143]]) {
  process.on(sig, () => { cleanup(); process.exit(code) })
}
try {
  const started = run(['run', '--rm', '-d', '--name', C, '-e', 'POSTGRES_PASSWORD=throwaway', 'postgres:17-alpine'])
  if (started.code !== 0) throw new Error(`docker run failed (exit ${started.code}): ${started.out.trim()}`)
  await waitReady()
  const r = run(['exec', '-i', C, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-f', '-'],
    'CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;')
  if (r.code !== 0) throw new Error(r.out)

  results.push(await race('A: reciprocal links (A→B vs B→A) — exactly one is refused',
    tx(`UPDATE public.detachments SET parent_detachment_id = '${I.B}' WHERE id = '${I.A}'; SELECT pg_sleep(2.5);`),
    tx(`UPDATE public.detachments SET parent_detachment_id = '${I.A}' WHERE id = '${I.B}';`),
    {
      loser: 'either',
      message: /itself a sub-detachment|own sub-detachments|deadlock detected/,
      post: assertSql(`(SELECT count(*) FROM public.detachments WHERE parent_detachment_id IS NOT NULL) = 1`, 'expected exactly one link after the reciprocal race'),
    }))
  results.push(await race('B1: link first, then the main ends — the main is refused',
    tx(`UPDATE public.detachments SET parent_detachment_id = '${I.M}' WHERE id = '${I.S}'; SELECT pg_sleep(2.5);`),
    tx(`UPDATE public.detachments SET status = 'terminated', end_date = current_date WHERE id = '${I.M}';`),
    {
      loser: 's2',
      message: /Terminate or unlink its live sub-detachments before ending this main detachment/,
      post: assertSql(`(SELECT parent_detachment_id FROM public.detachments WHERE id = '${I.S}') = '${I.M}'
        AND (SELECT status FROM public.detachments WHERE id = '${I.M}') = 'operational'`, 'expected the link to stand and the main to stay operational'),
    }))
  results.push(await race('B2: the main ends first, then a link — the link is refused',
    tx(`UPDATE public.detachments SET status = 'terminated', end_date = current_date WHERE id = '${I.M}'; SELECT pg_sleep(2.5);`),
    tx(`UPDATE public.detachments SET parent_detachment_id = '${I.M}' WHERE id = '${I.S}';`),
    {
      loser: 's2',
      message: /A live sub-detachment needs a live main detachment/,
      post: assertSql(`(SELECT parent_detachment_id FROM public.detachments WHERE id = '${I.S}') IS NULL
        AND (SELECT status FROM public.detachments WHERE id = '${I.M}') = 'terminated'`, 'expected no link under the terminated main'),
    }))
} finally {
  cleanup()
}
const all = results.length === 3 && results.every((x) => x.pass)
if (mutate === 'no-lock') {
  // The mutation must fail for the right reason: without the parent lock BOTH sessions succeed in every race.
  const right = results.length === 3 && results.every((x) => x.why === 'both-succeeded')
  console.log(right ? 'mutation: both sessions succeeded in every race (the lock is what prevents it)' : 'mutation: DID NOT FAIL FOR THE EXPECTED REASON')
  console.log(all ? 'races: ALL PASS' : 'races: FAIL')
  process.exit(right && !all ? 1 : 3)
}
console.log(all ? 'races: ALL PASS' : 'races: FAIL')
process.exit(all ? 0 : 1)
