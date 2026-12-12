#!/usr/bin/env node
// Run one migration's SQL against a THROWAWAY Postgres, several times, under
// deliberately different starting states ("arms"), and assert what each arm
// does.
//
// WHY THIS EXISTS. A migration that ends in a `DO $$ … $$` postcondition is the
// one shape CI verifies most expensively and most slowly: `migration-replay.yml`
// spins a whole local Supabase and replays ~800 files (~2.5 min) to tell you one
// bit. And it only ever replays ONE starting state — from zero — so a
// postcondition that is right from zero and wrong against production's real
// catalog (or vice versa) is not something replay can even express. PR #1073
// hit exactly that: the block asserted `authenticated` on 18 views, which was
// true on prod and false from zero.
//
// This runs the same SQL in ~2 s per arm against a disposable container, so you
// can ask "does it pass from zero AND on the prod ACL state?" and "does each
// control still FAIL when I break it?" before spending a CI round-trip.
//
// IT IS NOT A REPLACEMENT FOR `migration-replay.yml`. The world here is a
// synthetic fixture you wrote, so it proves the LOGIC of the block, never that
// the migration composes with the other 800. Prove the fixture is faithful by
// giving one arm the pre-fix SQL and matching CI's exact error string — see
// `expectError` on the `pre-fix` arm in scripts/sql-arms/*.mjs.
//
// USAGE
//   node scripts/verify-sql-arms.mjs scripts/sql-arms/<name>.mjs [--keep] [--attempt-id <32 hex>]
//   node scripts/verify-sql-arms.mjs --all          # every spec, one after another
//   node scripts/verify-sql-arms.mjs --all --skip-frozen --base <ref>   # …except frozen proofs whose inputs did not change
//   node scripts/verify-sql-arms.mjs --all --shard 2/6   # only the 2nd of 6 balanced shards (CI; scripts/lib/sql-arms-shard.mjs)
//                                                        # (combines with --skip-frozen: the split is over every spec)
//   node scripts/verify-sql-arms.mjs --cached [--base <ref>]   # a hand-run through the local result cache (below); alone, no other flag
//
// `--all` is what CI runs (a job in migration-replay.yml). It re-runs EVERY
// spec, not only the ones a PR touched (it first queues for one of
// SQLARMS_SLOTS machine-wide slots, default 2 — scripts/lib/sql-arms-slots.mjs),
// because the failure it is there to
// catch is an OLD spec going stale — a migration renamed out from under a
// `payloadFrom`, a fixture that no longer matches the schema it models. A spec
// that is never executed again proves whatever it proved on the day it was
// written and nothing after. Each spec runs in its own child process: the
// container is labelled with its PID, so one process cannot host two.
//
// `--skip-frozen --base <ref>` is OPT-IN and FAIL-CLOSED (scripts/lib/sql-arms-frozen.mjs has the registry and the why). A spec
// registered there as FROZEN (its subject is on production and every file it reads is final) is skipped — printed as
// `SKIP  frozen` — only when git positively lists what changed between <ref> and the working tree and none of it is one of
// that spec's exact input files or a shared input (this runner, its libs, the registry, the workflow). Anything uncertain
// runs the spec: no git, an unknown ref, a malformed registry. A registry path that no longer exists is a STALE registry
// and exits 2 rather than skipping. The final line reports executed vs skipped, and a run that executed ZERO specs still
// fails. Without both flags every spec runs exactly as before.
//
// A spec module default-exports:
//   {
//     image?:   'postgres:17-alpine',      // default
//     roles?:   ['anon','authenticated','service_role'],   // default (Supabase)
//     fixture:  'SQL that builds the world (the PRE-migration state)',
//     payload:  'the SQL under test',      // or payloadFrom: {file, from, to}
//     check?:   'the postcondition, run last',
//     template?: 'SQL run once after the fixture; every arm starts from a copy (TEMPLATE below)',
//     sessionTimeoutMs?: 300000,           // raises the 60s per-session cap (60000..600000); see SESSION TIMEOUT, justify in a comment
//     arms: [
//       { name, setup?, inject?, payload?, check?, expect: 'pass' },
//       { name, fromTemplate: false, … },   // with spec.template: this arm builds from the fixture, not the copy
//       { name, setup?, inject?, expectError: 'substring of the error' },
//       { name, setup?, inject?, race?: { s1, s2 }, check?, expect | expectError, alsoExpect? },   // race: two overlapping sessions
//     With expectError, EVERY session's real error must contain it; a RACE CONTROL's consequence errors (s2's gate after s1 died,
//     the check's assertion) are named in alsoExpect (string | string[]) — the first real error must still be expectError itself.
//     ],
//   }
//
// Statement order per arm:  fixture → setup → payload → inject → check
//
// TEMPLATE. A spec whose arms all start with the same expensive state may set `template: '<SQL>'`: the runner builds
// fixture → template ONCE into the database `arm_tpl` (a failed build fails the whole spec), and each arm then starts as
// `CREATE DATABASE arm TEMPLATE arm_tpl` and runs only setup → payload → inject → check. An arm with `fromTemplate: false`
// builds from the fixture instead. Only database contents are copied, never session state — rules in assembleArms
// (scripts/lib/sql-arms-attempts.mjs).
//
// SENTINEL. Every ARM session (single, pre, race_s1, race_s2, check) also gets a statement appended that only runs if
// psql reached the end of the session. Each session is judged on its own: a real error is recognised from STDERR only,
// and a session with no real error whose STDOUT lacks the sentinel's computed result is "SQLARMS: sentinel missing" and
// fails the arm whatever another session raised — so a quiet early stop (\q, COPY … FROM STDIN, a runaway \if) cannot
// pass vacuously. See scripts/lib/sql-arms-sentinel.mjs (why the proof is a PRODUCT, not text) and the self-test
// scripts/sql-arms/000-runner-sentinel-selftest.mjs.
//
// `setup` and `inject` are BOTH needed and are not interchangeable. `setup`
// perturbs the world the migration runs against; `inject` perturbs the world
// the postcondition then judges. A control that sabotages something the
// migration itself REVOKEs or GRANTs must use `inject`, or the migration
// quietly repairs the sabotage and the arm reports "no error" — which reads
// exactly like a passing migration. The harness calls that out as a TOOTHLESS
// control rather than a pass, because a control that cannot fail is the same
// silent-green failure the static guards keep shipping.
//
// Exit 0 only if EVERY arm matched its expectation. An arm that expects an
// error and gets none is a failure — that is what stops a control quietly
// going toothless.
//
// SESSION TIMEOUT. Each psql session is capped at 60s; a hung one is killed (client and server backend) and its arm fails with
// "TIMEOUT: … exceeded 60s and was killed". A spec whose single session is a genuinely heavy capture (a differential proof that
// reads thousands of cells in one psql run) may declare `sessionTimeoutMs` to RAISE the cap: an integer from 60000 to 600000
// (10 min; below 60s or above 10 min exits 2), so a hung arm still dies. It is NOT a knob for a slow or hung arm in general: the
// spec must say, in a comment next to the field, why one session needs that long. SQLARMS_SESSION_TIMEOUT_MS (integer ms) still
// wins over the spec; it overrides the cap for the test that drives this path
// (scripts/__tests__/sql-arms-session-timeout.test.ts). Rules: sessionTimeoutMs in scripts/lib/sql-arms-exec.mjs.
//
// CONTAINERS. One per run, named `sqlarms-<pid>-<random>` and labelled with its owner
// (pid, host, --keep). It is removed on success, failure, exceptions and
// SIGINT/SIGTERM/SIGHUP; `--keep` leaves it up for `docker exec` until you
// remove it. Every docker/psql call is an ASYNC subprocess
// (scripts/lib/sql-arms-exec.mjs), so a signal interrupts the call in flight —
// a slow arm, a pg_sleep, the readiness wait — removes the container and exits
// 130 at once. (With synchronous calls the handler could not run until the run
// had finished, which then exited 0.) Under --all the signal is forwarded to
// the running spec, which cleans up its own container before the parent exits.
// A SIGKILLed run cannot clean up, so the NEXT run sweeps containers whose
// owner is dead — never a live run's, never a `--keep` one,
// never an unlabelled one (see scripts/lib/sql-arms-containers.mjs).
//
// `--cached [--base <ref>]` only DELEGATES: it runs `node scripts/verify-sql-arms-cached.mjs --hand [--base <ref>]` (same cwd, output
// and exit code), which plans with the same permissions a full local `verify` has, runs only the specs not provably passed on this
// machine and fills the cache. It combines with nothing else (a spec, --all, --shard, --attempt-id, --skip-frozen, --keep): exit 2.
//
// LEDGER. Every LOCAL run of one spec is recorded in a per-spec attempt ledger: BEGIN before any docker work, END (pass /
// fail / interrupted) after, under `SQLARMS_CACHE_DIR` (default: sql-arms-cache in the pipeline-state folder inside the home directory's .claude folder, the same folder for every Claude account). A run killed
// without an END stays `running` and is treated as abandoned by the next ledger read, so a cached pass can never outlive an
// execution the ledger lost. When BEGIN cannot be recorded the run refuses to start (exit 2, "cannot record the attempt"):
// an execution the ledger cannot see would let a stale cached pass stand. Nothing is recorded in CI (`CI` set and
// non-empty). `--attempt-id <32 hex>` lets a caller (the cached wrapper) pick the record's name; single-spec mode only.
// Why and how it fails closed: §2 of docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md and
// scripts/lib/sql-arms-attempts.mjs.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { LedgerError, assembleArms, beginAttempt, endAttempt, executionHash, newAttemptId, payloadFrom } from './lib/sql-arms-attempts.mjs'
import { PS_FORMAT, classifyContainers, ownerLabelArgs, parsePsLines, pidIsAlive } from './lib/sql-arms-containers.mjs'
import { createExec, installInterruptHandlers, sessionTimeoutMs } from './lib/sql-arms-exec.mjs'
import { runSpecs } from './lib/sql-arms-run-all.mjs'
import { judgeArm, makeSentinel, withSentinel } from './lib/sql-arms-sentinel.mjs'
import { FROZEN_PROOFS, FROZEN_SHARED_INPUTS, frozenSkipDecision, listChangedSince, registryProblems, resolveBase } from './lib/sql-arms-frozen.mjs'
import { parseShard, planRun } from './lib/sql-arms-shard.mjs'
import { SlotTimeoutError, slotConfig } from './lib/sql-arms-slots.mjs'

const args = process.argv.slice(2)
const keep = args.includes('--keep')
// `--base <ref>` takes a value, which must not be mistaken for the spec path; `--base=<ref>` is the same flag.
const baseIx = args.findIndex((a) => a === '--base' || a.startsWith('--base='))
const baseArg = baseIx === -1 ? undefined : args[baseIx].startsWith('--base=') ? args[baseIx].slice('--base='.length) : args[baseIx + 1]
// `--attempt-id <id>` / `--attempt-id=<id>` likewise: its value is never the spec path.
const attemptIx = args.findIndex((a) => a === '--attempt-id' || a.startsWith('--attempt-id='))
const attemptIdArg = attemptIx === -1 ? undefined : args[attemptIx].startsWith('--attempt-id=') ? args[attemptIx].slice('--attempt-id='.length) : args[attemptIx + 1]
const skipFrozen = args.includes('--skip-frozen')
const valueIndex = (ix) => (ix !== -1 && !args[ix].includes('=') ? ix + 1 : -1)
const specPath = args.find((a, i) => !a.startsWith('--') && i !== valueIndex(baseIx) && i !== valueIndex(attemptIx))

// `--cached` is exclusive: it hands the whole run to the cached wrapper (scripts/verify-sql-arms-cached.mjs --hand) and takes only an optional
// `--base <ref>`; anything else on the line is a usage error before anything starts. The wrapper path comes from argv[1], as runnerEntry does.
if (args.includes('--cached')) {
  const usage = (m) => { console.error(`verify-sql-arms: ${m}\nusage: node scripts/verify-sql-arms.mjs --cached [--base <ref>]`); process.exit(2) }
  const rest = args.filter((a) => a !== '--cached')
  const extra = rest.filter((a, i) => !(a === '--base' || a.startsWith('--base=') || (i > 0 && rest[i - 1] === '--base')))
  if (extra.length > 0) usage(`--cached cannot be combined with ${extra.join(' ')}`)
  if (rest.length !== args.length - 1) usage('--cached is given once')
  const r = spawnSync(process.execPath, [path.join(path.dirname(process.argv[1]), 'verify-sql-arms-cached.mjs'), '--hand', ...rest], { stdio: 'inherit' })
  process.exit(r.error || r.status === null ? 1 : r.status)
}

// A malformed id, or one given with --all (it names ONE spec's record), is a usage error before anything starts.
if (attemptIx !== -1) {
  const usage = (m) => { console.error(`verify-sql-arms: ${m}\nusage: node scripts/verify-sql-arms.mjs <spec.mjs> --attempt-id <32 lowercase hex>`); process.exit(2) }
  if (args.includes('--all')) usage('--attempt-id only applies to a single spec, not --all')
  if (typeof attemptIdArg !== 'string' || !/^[0-9a-f]{32}$/.test(attemptIdArg)) usage('--attempt-id needs 32 lowercase hex characters')
}

// The two flags only make sense together and only with --all. A lone flag is a typo, and silently ignoring it would run
// (or skip) something other than what was asked, so it is a usage error before anything starts.
if (skipFrozen || baseIx !== -1) {
  const usage = (m) => { console.error(`verify-sql-arms: ${m}\nusage: node scripts/verify-sql-arms.mjs --all --skip-frozen --base <ref>`); process.exit(2) }
  if (!args.includes('--all')) usage('--skip-frozen and --base only apply to --all')
  if (!skipFrozen) usage('--base needs --skip-frozen')
  if (baseIx === -1) usage('--skip-frozen needs --base <ref> (the ref the frozen inputs are compared against)')
  if (typeof baseArg !== 'string' || baseArg === '' || baseArg.startsWith('--')) usage('--base needs a ref')
}

const SPEC_DIR = path.join('scripts', 'sql-arms')

// --shard i/n narrows --all to one balanced slice. Validated here, before anything else runs: a typo
// (or --shard on a single spec) must fail loudly, never quietly mean "all" or "none".
const shardArg = args.findIndex((a) => a === '--shard' || a.startsWith('--shard='))
let shard = null
if (shardArg !== -1) {
  try {
    if (!args.includes('--all')) throw new RangeError('--shard only works together with --all')
    shard = parseShard(args[shardArg] === '--shard' ? args[shardArg + 1] : args[shardArg].slice('--shard='.length))
  } catch (e) {
    console.error(`${e.message}\nusage: node scripts/verify-sql-arms.mjs --all --shard i/n   (1 <= i <= n <= 8)`)
    process.exit(2)
  }
}

if (args.includes('--all')) {
  let names
  try {
    names = fs.readdirSync(SPEC_DIR).filter((f) => f.endsWith('.mjs')).sort()
  } catch (e) {
    console.error(`cannot read ${SPEC_DIR}: ${e.message}`)
    console.error('(run from the repo root)')
    process.exit(2)
  }

  // ZERO specs is a FAILURE, not a clean run. A glob that matches nothing exits
  // 0 and prints nothing, which reads in a CI log exactly like every spec
  // passing — the same silent-green shape the arms themselves exist to stop.
  // If this directory is ever genuinely emptied, delete the CI job deliberately.
  if (names.length === 0) {
    console.error(`no specs found in ${SPEC_DIR}/ — refusing to report success`)
    process.exit(1)
  }

  // FROZEN PROOFS (opt-in). Decided here, BEFORE anything starts, so a stale registry fails in seconds and not after a slot
  // wait. Every path through this block that is not a positive "inputs unchanged" leaves `skip` empty and runs the spec.
  let skip = new Set()
  let baseLabel = ''
  if (skipFrozen) {
    const problems = registryProblems({ frozen: FROZEN_PROOFS, shared: FROZEN_SHARED_INPUTS })
    if (problems.length > 0) {
      console.error(`verify-sql-arms: the frozen-proof registry (scripts/lib/sql-arms-frozen.mjs) is stale or malformed:`)
      for (const p of problems) console.error(`  - ${p}`)
      console.error('fix the registry, or run without --skip-frozen')
      process.exit(2)
    }
    const sha = resolveBase({ base: baseArg })
    const changed = sha === null ? null : listChangedSince({ base: sha })
    baseLabel = sha === null ? baseArg : sha.slice(0, 7)
    if (changed === null) {
      console.log(`skip-frozen: git cannot list what changed since ${baseArg} (unknown ref, shallow clone or git error) — running EVERY spec`)
    }
    const decision = frozenSkipDecision({ frozen: FROZEN_PROOFS, shared: FROZEN_SHARED_INPUTS, changed })
    // a registry spec that is not in the directory listing would be "skipped" without ever having been a candidate
    skip = new Set([...decision.skip].filter((n) => names.includes(n)))
    for (const n of decision.run) console.log(`frozen  ${n}: running — ${decision.reasons[n]}`)
  }
  const toRun = names.filter((n) => !skip.has(n))

  // ZERO EXECUTED specs is a failure too: skipping everything proves nothing, however it came about.
  if (toRun.length === 0) {
    console.error(`no specs left to execute in ${SPEC_DIR}/ (${skip.size} skipped) — refusing to report success`)
    process.exit(1)
  }

  // SHARD (CI). planRun splits the FULL listing, never `toRun` (why: scripts/lib/sql-arms-shard.mjs). The zero-executed
  // rule above stays whole-run; a shard whose specs are all frozen-skipped executes nothing and exits 0 (the aggregate
  // job still needs every shard green). Without --shard, `mine` is the whole listing and `mineToRun` equals `toRun`.
  const { mine, toRun: mineToRun, skipped: skippedHere } = planRun({ names, skip, shard })
  if (shard) {
    console.log(
      `shard ${shard.index}/${shard.total}: ${mine.length} of ${names.length} specs${skippedHere.length > 0 ? ` (${skippedHere.length} frozen-skipped)` : ''}: ${mine.join(' ')}`,
    )
  }
  if (mineToRun.length === 0) {
    for (const n of skippedHere) console.log(`SKIP  frozen  ${n}  (inputs unchanged since ${baseLabel})`)
    console.log(`\nshard ${shard?.index}/${shard?.total}: nothing to execute (${skippedHere.length} frozen-skipped).`)
    process.exit(0)
  }

  // The slot queue, signal forwarding and PASS/FAIL/SKIP lines live in scripts/lib/sql-arms-run-all.mjs (shared with the cached
  // wrapper). This block keeps the listing, the refusals, --shard and the summary.
  let slotCfg
  try {
    slotCfg = slotConfig()
  } catch (e) {
    console.error(e.message)
    process.exit(2)
  }

  const startedAll = Date.now()
  let failures
  try {
    ;({ failures } = await runSpecs({
      runnerEntry: process.argv[1],
      names: mine,
      specDir: SPEC_DIR,
      skip: (name) => (skip.has(name) ? `SKIP  frozen  ${name}  (inputs unchanged since ${baseLabel})` : null),
      slot: slotCfg,
    }))
  } catch (e) {
    if (!(e instanceof SlotTimeoutError)) throw e
    console.error(`${e.message}\n(no spec ran — re-run when the machine is quieter, or raise SQLARMS_SLOT_WAIT_MIN)`)
    process.exit(1)
  }

  // The full output of a failing spec, replayed at the bottom where the log
  // ends — so a red run starts from the failing arm rather than a second
  // round-trip to reproduce it locally.
  for (const f of failures) {
    console.error(`\n${'='.repeat(72)}\nFAILED: ${f.name} (exit ${f.status})\n${'='.repeat(72)}`)
    console.error(f.out.trimEnd())
  }

  const elapsed = ((Date.now() - startedAll) / 1000).toFixed(0)
  // X/Y is passed/EXECUTED; skipped frozen proofs are counted apart so a green line cannot hide how much did not run.
  // Under --shard both count this shard only.
  console.log(
    `\n${mineToRun.length - failures.length}/${mineToRun.length} specs passed in ${elapsed}s${skippedHere.length > 0 ? ` (${skippedHere.length} skipped: frozen, inputs unchanged)` : ''}${shard ? ` [shard ${shard.index}/${shard.total}]` : ''}.`,
  )
  process.exit(failures.length > 0 ? 1 : 0)
}

if (!specPath) {
  console.error('usage: node scripts/verify-sql-arms.mjs <spec.mjs> [--keep]')
  console.error('       node scripts/verify-sql-arms.mjs --all [--skip-frozen --base <ref>]')
  process.exit(2)
}

// BEGIN comes before ANYTHING else (the spec import, the assembly, every docker call): an execution the ledger cannot see would let
// a stale cached pass stand, so when BEGIN cannot be recorded nothing runs. A `--attempt-id` already used is refused here too.
const specName = path.basename(specPath)
let attempt
try {
  attempt = await beginAttempt({ spec: specName, attemptId: attemptIdArg ?? newAttemptId(), worktree: process.cwd() })
} catch (e) {
  if (!(e instanceof LedgerError)) throw e
  console.error(`verify-sql-arms: cannot record the attempt in the SQL-arms ledger (${e.message}). Nothing ran: an execution the ledger cannot see would let a stale cached pass stand. Fix the directory, or point SQLARMS_CACHE_DIR at a writable one.`)
  process.exit(2)
}
let execHash = null // set once the arms are assembled; an earlier failure records null
let outcomeRecorded = false
/** END of the attempt, once. A failure to write it is reported and swallowed: the record then stays "running" and is abandoned by a later read. */
async function recordEnd(outcome) {
  if (outcomeRecorded) return
  outcomeRecorded = true
  try {
    await endAttempt({ spec: specName, attemptId: attempt.attemptId, outcome, execHash })
  } catch (e) {
    console.error(`verify-sql-arms: could not record the ${outcome} in the ledger (${e.message}); a record left "running" is treated as abandoned and a later ledger read repairs the state`)
  }
}

let spec
let basePayload
let assembled
try {
  spec = (await import(path.resolve(specPath))).default
  // The runner executes FROM this pure assembly (scripts/lib/sql-arms-attempts.mjs), so what it runs and what is hashed for the
  // result cache are the same bytes.
  basePayload = spec.payload ?? payloadFrom(spec.payloadFrom)
  assembled = assembleArms(spec, basePayload)
  execHash = executionHash(assembled)
} catch (e) {
  await recordEnd('fail') // a missing payloadFrom anchor, a spec that does not import: never left "running"
  throw e
}
const { image, roles } = assembled

// PID + a random run id: a PID alone gets reused by the OS, and a reused name
// must never collide with (and so delete) a `--keep` container from an earlier
// run. Unique per run, so there is no "remove any old container with my name" step.
const container = `sqlarms-${process.pid}-${randomBytes(3).toString('hex')}`

const exec = createExec()

/**
 * Run a docker command; throw (with its stderr) on a non-zero exit.
 * @param {string[]} a
 */
async function docker(a) {
  const r = await exec.run('docker', a)
  if (r.code !== 0) throw new Error(`docker ${a[0]} failed (exit ${r.code}): ${r.stderr.trim()}`)
  return r.stdout
}

// Every session gets an application_name (sync: unique per call; race: the fixed
// 'race_s1' / 'race_s2' — specs' WAIT_FOR_S2 reads pg_stat_activity for 'race_s2').
// Killing the host-side `docker exec` client does NOT stop the server backend it
// opened: a hung statement (a lock wait, pg_sleep) keeps running inside the
// container, holding its locks and its connection to the `arm` database — so the
// NEXT arm's DROP DATABASE fails ("being accessed by other users"), is swallowed by
// psql() below, and that arm runs against the PREVIOUS arm's world. The name is how
// we find and terminate exactly that backend.
// 60s unless the spec declares sessionTimeoutMs (60s..10min) or SQLARMS_SESSION_TIMEOUT_MS is set (test-only, wins over the spec) —
// sessionTimeoutMs in scripts/lib/sql-arms-exec.mjs.
let SESSION_TIMEOUT_MS
try {
  SESSION_TIMEOUT_MS = sessionTimeoutMs(process.env, spec.sessionTimeoutMs)
} catch (e) {
  console.error(e.message)
  process.exit(2)
}
let sessionSeq = 0
const nextSyncAppName = () => `sqlarms_${process.pid}_sync_${++sessionSeq}`

/** Terminate the server backend(s) a timed-out session left behind. Best effort (10s cap). */
async function terminateBackends(appName) {
  try {
    await exec.run('docker', ['exec', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-q', '-At', '-c',
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${appName}'`],
    { timeoutMs: 10_000 })
  } catch { /* container gone or backend already exited */ }
}

/**
 * One psql session in the throwaway container, with an application_name and the
 * SESSION_TIMEOUT_MS cap. A session that exceeds it is killed (client AND backend)
 * and its output gets a TIMEOUT error appended, so a hung arm fails instead of
 * hanging the runner.
 * @param {string} db
 * @param {string} sql
 * @param {string} appName
 * @param {string} label  what the TIMEOUT message calls the session
 */
async function runPsql(db, sql, appName, label) {
  const r = await exec.run('docker', ['exec', '-i', '-e', `PGAPPNAME=${appName}`, container, 'psql', '-U', 'postgres', '-d', db, '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: sql, timeoutMs: SESSION_TIMEOUT_MS })
  if (r.timedOut) await terminateBackends(appName)
  return { r, timeout: r.timedOut ? `\nERROR:  TIMEOUT: ${label} exceeded ${SESSION_TIMEOUT_MS / 1000}s and was killed\n` : '' }
}

/** Pipe SQL into psql in the throwaway container; return its output (stdout, plus stderr when it failed). */
async function psql(db, sql) {
  const { r, timeout } = await runPsql(db, sql, nextSyncAppName(), 'psql session')
  return (r.code === 0 && !r.timedOut ? r.stdout : `${r.stdout}${r.stderr}`) + timeout
}

// One sentinel per runner process (two random 6-digit integers; psql must print their product).
const SENTINEL = makeSentinel()

/**
 * One ARM session — single, pre, race_s1, race_s2 or check — with the sentinel appended. Returns the raw record
 * (stdout and stderr kept apart) for judgeArm, which judges every session on its own. Race sessions use their fixed
 * application_name (they must overlap in time) and report both streams. Runner plumbing (roles, DROP/CREATE DATABASE)
 * keeps using bare psql() and gets no sentinel.
 */
async function armSession(name, sql, { appName = nextSyncAppName(), race = false, db = 'arm' } = {}) {
  const { r, timeout } = await runPsql(db, withSentinel(sql, SENTINEL), appName, race ? 'race session' : 'psql session')
  return { name, r, timeout, bothStreams: race }
}

/**
 * Remove our container — synchronous, for the signal path and `finally` alike (bounded: a wedged daemon must not hold the exit).
 * `-v` matters: this `rm -f` beats `--rm`'s auto-remove, and without it the postgres image's anonymous
 * data volume (~65 MB) is orphaned on every run.
 */
function removeContainer() {
  spawnSync('docker', ['rm', '-f', '-v', container], { stdio: 'ignore', timeout: 30_000 })
}

const TEMPLATE_DB = 'arm_tpl'

/** Read the catalog back: psql() swallows errors, so a CREATE DATABASE is believed only once pg_database shows it. */
async function databaseExists(db) {
  const out = await psql('postgres', `SELECT 'sqlarms-db=' || count(*)::text FROM pg_database WHERE datname = '${db}';`)
  return out.includes('sqlarms-db=1')
}

/**
 * `arm` as a copy of TEMPLATE_DB. CREATE DATABASE … TEMPLATE refuses while any session is connected to the template, and the
 * backend of the build session (or of a timed-out arm's dblink) can outlive its psql client by a moment — so terminate
 * whatever is still there and retry (bounded, ~10 s), then throw rather than let the arm run against no database.
 */
async function cloneTemplate() {
  for (let attempt = 0; attempt < 40; attempt++) {
    await psql('postgres', `CREATE DATABASE arm TEMPLATE ${TEMPLATE_DB};`)
    if (await databaseExists('arm')) return
    await psql('postgres', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEMPLATE_DB}';`)
    await exec.run('docker', ['exec', container, 'sh', '-c', 'sleep 0.25'])
  }
  throw new Error(`verify-sql-arms: CREATE DATABASE arm TEMPLATE ${TEMPLATE_DB} kept failing — a session would not leave the template`)
}

// SIGKILL runs no handler and no `finally`, so a killed run's container
// survives it. Each run therefore sweeps the leftovers of DEAD runs first —
// only labelled, same-host, not-`--keep` containers whose owner PID is gone
// (scripts/lib/sql-arms-containers.mjs has the full rule and why). Anything it
// may not judge is reported, never removed.
async function sweepDeadRuns() {
  let rows
  try {
    rows = parsePsLines(await docker(['ps', '-a', '--filter', 'name=sqlarms-', '--format', PS_FORMAT]))
  } catch {
    return // docker unreachable — the `docker run` below reports that properly
  }
  const c = classifyContainers(rows, { host: os.hostname(), isAlive: pidIsAlive })
  for (const row of c.remove) {
    try { await docker(['rm', '-f', '-v', row.name]) } catch { /* a concurrent run got it first */ }
  }
  if (c.remove.length) console.log(`swept ${c.remove.length} container(s) left by dead runs: ${c.remove.map((r) => r.name).join(' ')}`)
  if (c.kept.length) console.log(`kept on purpose (--keep), remove when done: docker rm -f -v ${c.kept.map((r) => r.name).join(' ')}`)
  if (c.legacy.length) console.log(`unlabelled (pre-label) sqlarms containers, not touched — check and remove by hand: ${c.legacy.map((r) => r.name).join(' ')}`)
}
// Ctrl-C / kill / a closed terminal must not leak the container either
// (process.exit skips finally). Installed BEFORE `docker run`, which is now
// interruptible too: `rm -f` of a container that never existed is harmless,
// and the name is unique to this run, so it can only ever be our own. (If the
// signal lands while `docker run` is still pulling, the daemon can create the
// container after this rm — it carries our PID label, so the next run's sweep
// removes it once this process is gone.)
installInterruptHandlers({
  exec,
  cleanup: async () => {
    if (keep) console.log(`\ninterrupted — container kept (remove with docker rm -f -v ${container}): docker exec -it ${container} psql -U postgres -d arm`)
    else removeContainer()
    await recordEnd('interrupted')
  },
})

let failed = 0
try {
  await sweepDeadRuns()
  await docker(['run', '--rm', '-d', '--name', container,
    ...ownerLabelArgs({ pid: process.pid, host: os.hostname(), keep }),
    '-e', 'POSTGRES_PASSWORD=throwaway', image])
  // Readiness: sleep INSIDE the container (the agent sandbox blocks a host
  // sleep). Bounded — 200 × 0.3 s ≈ 60 s — so a Postgres that never comes up
  // fails the run (and the `finally` removes the container) instead of hanging.
  await docker(['exec', container, 'sh', '-c',
    'i=0; until pg_isready -U postgres -q 2>/dev/null; do i=$((i+1)); [ "$i" -ge 200 ] && { echo "verify-sql-arms: Postgres not ready after ~60s" >&2; exit 1; }; sleep 0.3; done'])

  // Roles are CLUSTER-wide, not per-database — create once, then DROP/CREATE
  // DATABASE per arm. (Creating them in the fixture fails on the second arm.)
  //
  // 🚨 …AND `pg_isready` IS NOT ENOUGH, BECAUSE THE POSTGRES ENTRYPOINT STARTS
  // THE SERVER TWICE. `docker run postgres` runs initdb, brings a TEMPORARY
  // server up on the unix socket to run its init scripts, shuts it down, and
  // only then starts the real one. `pg_isready` answers yes to the temporary
  // server, so a CREATE ROLE issued in that window can land on a server that is
  // already shutting down: the statement fails, psql's error is swallowed by
  // this helper, and every arm then dies on the fixture's first GRANT with
  //     ERROR: role "authenticated" does not exist
  // — a WHOLE SPEC red, with a DIFFERENT role missing from run to run depending
  // on where the restart fell. That symptom has been blamed on stale `sqlarms-*`
  // containers; it is not that, and `docker rm -f` does not fix it.
  //
  // So don't trust the create: CREATE, then READ THE CATALOG BACK, and retry
  // across the restart until every role is really there. The verification is a
  // plain SELECT rather than a DO block that RAISEs on purpose — `psql` here
  // swallows errors, so a raise would have to be recovered from stderr text,
  // and a raising pre-flight in scripts/ is exactly the shape
  // `npm run lint:replay` (rule C) exists to stop.
  const rolesSql = roles.map((x) => `'${x}'`).join(', ')
  const rolesPresent = async () => {
    const out = await psql('postgres', `SELECT 'sqlarms-roles=' || count(*)::text FROM pg_roles WHERE rolname IN (${rolesSql});`)
    return out.includes(`sqlarms-roles=${roles.length}`)
  }
  let ready = false
  for (let attempt = 0; attempt < 60 && !ready; attempt++) {
    // A duplicate-role error here is harmless and expected on a retry: each
    // CREATE is its own psql invocation, so ON_ERROR_STOP aborts only that one.
    for (const r of roles) await psql('postgres', `CREATE ROLE ${r} NOLOGIN;`)
    ready = await rolesPresent()
    if (!ready) await exec.run('docker', ['exec', container, 'sh', '-c', 'sleep 0.5'])
  }
  if (!ready) {
    throw new Error(`verify-sql-arms: ${roles.join(', ')} did not all appear in pg_roles after 60 attempts — the throwaway Postgres never settled`)
  }

  // TEMPLATE (spec.template; why and what survives the copy: assembleArms in scripts/lib/sql-arms-attempts.mjs). The world is
  // built ONCE into TEMPLATE_DB, judged like an arm that expects a pass (stderr error or missing sentinel = the build failed),
  // and a failed build throws: the whole spec is red, never "every arm ran against an empty database".
  if (assembled.template !== undefined) {
    const t0 = Date.now()
    await psql('postgres', `DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE);`)
    await psql('postgres', `CREATE DATABASE ${TEMPLATE_DB};`)
    if (!(await databaseExists(TEMPLATE_DB))) throw new Error(`verify-sql-arms: CREATE DATABASE ${TEMPLATE_DB} did not take`)
    const built = judgeArm({ name: 'template', expect: 'pass' }, [await armSession('template', assembled.template, { db: TEMPLATE_DB })], SENTINEL)
    if (!built.ok) throw new Error(`verify-sql-arms: the template build (fixture + spec.template) failed — no arm ran:\n${built.detail}`)
    console.log(`  · template built in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  }

  for (const arm of assembled.arms) {
    await psql('postgres', 'DROP DATABASE IF EXISTS arm WITH (FORCE);')
    if (arm.fromTemplate) await cloneTemplate()
    else await psql('postgres', 'CREATE DATABASE arm;')
    let sessions
    if (arm.kind === 'race') {
      // fixture → setup → payload → inject in one session; then the two racing
      // sessions overlap; then the postcondition in a fresh session. s1 must
      // hold its transaction open until s2 is seen BLOCKED on it (see the
      // spec's WAIT_FOR_S2), otherwise the arm proves nothing.
      const pre = await armSession('pre', arm.pre)
      const s1 = armSession('race_s1', arm.race.s1, { appName: 'race_s1', race: true })
      await new Promise((r) => setTimeout(r, 300))
      const s2 = armSession('race_s2', arm.race.s2, { appName: 'race_s2', race: true })
      const [o1, o2] = await Promise.all([s1, s2])
      sessions = [pre, o1, o2, await armSession('check', arm.check)]
    } else {
      sessions = [await armSession('single', arm.sql)]
    }
    // Every session is judged on its own (scripts/lib/sql-arms-sentinel.mjs judgeArm): a real error comes from STDERR only,
    // and a session that neither errored nor printed the sentinel product fails the arm even if another session raised
    // the expected error.
    const { ok, detail } = judgeArm(arm, sessions, SENTINEL)
    if (!ok) failed++
    console.log(`  ${ok ? '✓' : '✗'} ${arm.name}\n      ${detail.replace(/\n/g, '\n      ')}`)
  }

  console.log(`\n${assembled.arms.length - failed}/${assembled.arms.length} arms matched.`)
  // exitCode, NOT process.exit(): process.exit skips the finally below and
  // would leak the container on every red run.
  if (failed > 0) process.exitCode = 1
} catch (e) {
  await recordEnd('fail') // docker missing, Postgres never ready, an exception in an arm: the attempt must not stay "running"
  throw e
} finally {
  if (!keep) {
    removeContainer()
  } else {
    console.log(`\ncontainer kept (remove with docker rm -f -v ${container}): docker exec -it ${container} psql -U postgres -d arm`)
  }
}

// Reached only when the run above completed (an exception was recorded as a fail by the catch and propagated).
await recordEnd(failed > 0 ? 'fail' : 'pass')
