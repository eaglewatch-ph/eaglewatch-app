#!/usr/bin/env node
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// scripts/test-store-group-races.mjs — two real sessions racing on store-group
// writes (spec §9 "Concurrency"). Own throwaway container; needs only docker.
//   npm run test:store-group-races                          → last line "races: ALL PASS"
//   npm run test:store-group-races -- --mutate=no-lock-first → drops the BEFORE STATEMENT
//        lock triggers; Race A must then deadlock and the last line must read "races: FAIL"
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { ids as I, fixture, N0, asUser, expectGroups, expectGapless } from './lib/store-groups-sql-fixture.mjs'

const MIGRATION = fs.readFileSync('supabase/migrations/20261005120000_store_group_names_schema.sql', 'utf8')
const mutate = process.argv.find((a) => a.startsWith('--mutate='))?.slice('--mutate='.length) ?? null
if (mutate !== null && mutate !== 'no-lock-first') {
  console.error(`unknown --mutate value "${mutate}". usage: test-store-group-races.mjs [--mutate=no-lock-first]`)
  process.exit(2)
}
const C = `sgraces-${process.pid}`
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
  r = run(PSQL('races'), fixture + MIGRATION + N0)
  if (r.code !== 0) throw new Error(r.out)
  if (mutate === 'no-lock-first') {
    r = run(PSQL('races'), `DROP TRIGGER store_groups_lock_ins ON public.detachments;
      DROP TRIGGER store_groups_lock_del ON public.detachments;
      DROP TRIGGER store_groups_lock_upd ON public.detachments;
      DROP TRIGGER store_groups_lock_sup ON public.detachment_supervisors;
      DROP TRIGGER store_groups_lock_emp ON public.employees;`)
    if (r.code !== 0) throw new Error(r.out)
  }
}

// s1 starts, s2 starts 800ms later. Both must exit 0 with no deadlock, and `post` must pass.
// minBlockedMs: s2 must have waited at least this long (backstop), and a third connection must
// have SEEN an ungranted advisory-lock waiter (proves an ungranted advisory-lock waiter existed
// while s2 ran, i.e. the race really happened).
async function race(name, s1, s2, post, minBlockedMs = 0) {
  resetWorld()
  const p1 = runAsync(s1)
  await sleep(800)   // let s1 reach its first statement before s2 starts
  const p2 = runAsync(s2)
  let sawWaiter = minBlockedMs === 0     // third connection: poll until an ungranted advisory-lock waiter is seen
  for (let i = 0; i < 10 && !sawWaiter; i++) {
    await sleep(150)
    const poll = await runAsync(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted;`)
    const n = poll.out.trim()   // a failed psql poll (error text, non-zero exit) must never read as "waiter seen"
    sawWaiter = poll.code === 0 && /^\d+$/.test(n) && Number(n) > 0
  }
  const [r1, r2] = await Promise.all([p1, p2])
  const deadlock = /deadlock detected/.test(r1.out + r2.out)
  let pass = r1.code === 0 && r2.code === 0 && !deadlock && r2.ms >= minBlockedMs && sawWaiter
  let postOut = ''
  if (pass) { const p = run(PSQL('races'), post); pass = p.code === 0; postOut = p.out }
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
  if (!pass) console.log(`  s1 exit ${r1.code} (${r1.ms}ms): ${r1.out.trim()}\n  s2 exit ${r2.code} (${r2.ms}ms): ${r2.out.trim()}${deadlock ? '\n  → DEADLOCK (40P01)' : ''}${sawWaiter ? '' : '\n  → no session was ever seen waiting on the advisory lock'}\n  post: ${postOut.trim()}`)
  return { pass, deadlock }
}

const tx = (who, body) => `BEGIN; ${who ? asUser(who) : ''} ${body} COMMIT;`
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

  results.push(await race('A: two direct group writes on different branches serialise (no 40P01)',
    tx(null, `UPDATE public.detachments SET store_group = NULL WHERE id = '${I.P4}'; SELECT pg_sleep(2.5);`),
    tx(null, `UPDATE public.detachments SET store_group = NULL WHERE id IN ('${I.P1}','${I.P2}','${I.P3}');`),
    expectGroups({ P7: 1, P5: 2, P8: 3, P11: 4, P1: null, P4: null }) + expectGapless('PS'),
    1000))
  results.push(await race('B: a move RPC vs an unchanged Supervisors save on the same client',
    tx(I.ADMIN, `SELECT public.move_store_group_branch('${I.P10}', 'new', NULL, NULL); SELECT pg_sleep(2.5);`),
    tx(null, `SELECT public.sync_detachment_supervisors('${I.P5}', '[{"employee_id":"${I.SA2}","position":"Security Assistant"}]'::jsonb);`),
    expectGroups({ P10: 4, P5: 5, P6: 5 }) + expectGapless('PS'),
    1000))
  results.push(await race('C: two move RPCs on different branches serialise; final numbering valid',
    tx(I.ADMIN, `SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]); SELECT pg_sleep(2.5);`),
    tx(I.ADMIN, `SELECT public.move_store_group_branch('${I.P13}', 'new', NULL, NULL);`),
    expectGroups({ P10: 1, P13: 4 }) + expectGapless('PS'),
    1000))
} finally {
  cleanup()
}
const all = results.length === 3 && results.every((x) => x.pass)
console.log(all ? 'races: ALL PASS' : 'races: FAIL')
if (mutate === 'no-lock-first') {
  // The mutation must fail for the right reason: Race A deadlocks, and B/C (RPCs lock for themselves) still pass.
  const right = results.length === 3 && !results[0].pass && results[0].deadlock && results[1].pass && results[2].pass
  console.log(right ? 'mutation: deadlock confirmed (40P01)' : 'mutation: FAILED FOR THE WRONG REASON')
  process.exit(right ? 1 : 3)
}
process.exit(all ? 0 : 1)
