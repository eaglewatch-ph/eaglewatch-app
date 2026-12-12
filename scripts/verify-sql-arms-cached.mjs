#!/usr/bin/env node
// The SQL-arms local result cache's command line (docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md §4 and §5).
//
//   node scripts/verify-sql-arms-cached.mjs --make-plan --base <40-hex> [--frozen-skip] [--read] [--publish]
//       prints the plan (one line of JSON) to stdout: which specs are cached, frozen or must run (scripts/lib/sql-arms-cache.mjs
//       makePlan). A plan problem of any kind is a message on stderr and exit 2.
//   node scripts/verify-sql-arms-cached.mjs --plan <file>
//       runs a plan: the specs it lists under `run`, one runner child each through the same loop as `verify-sql-arms.mjs --all`
//       (scripts/lib/sql-arms-run-all.mjs), publishing a pass after each one that earned it. Exit 0 = every executed spec passed;
//       1 = a spec failed, the plan is malformed or stale, or nothing executed; 2 = usage.
//   node scripts/verify-sql-arms-cached.mjs --clear [--ledger]
//       empties the pass store (and with --ledger the attempt ledger too).
//   node scripts/verify-sql-arms-cached.mjs --hand [--base <ref>]
//       a hand-run of the arms through the cache (`npm run verify:sql-arms -- --cached` delegates here): resolves the base (the
//       merge-base with origin/main unless --base), takes the SAME three permissions a full local verify takes
//       (sqlArmsPermissions in scripts/lib/sql-arms-step.mjs, the current branch, default branch main), makes the plan in-process,
//       writes it to .verify/sql-arms-hand-plan.json and runs it like --plan. SQLARMS_CACHE=off is refused (exit 2): that switch means
//       "no cache", so use `npm run verify:sql-arms -- --all`. VERIFY_SQL_ARMS=always runs everything and publishes, as in verify.
//
// LOCAL ONLY. With `CI` set and non-empty every mode exits 2 before it plans, reads or writes anything.
//
// WHY A WRAPPER AND NOT THE RUNNER. The runner may not import the tracer (it pulls in `typescript`, which the completeness rules forbid
// in runner code), and publishing right after each spec means a run killed at verify's step cap keeps the passes it already earned.
// The runner's own contribution is the attempt ledger: it records BEGIN before docker and END after, so a failure by ANY caller
// (a hand run, another worktree, `--all`) revokes older passes without this file doing anything.
//
// A PLAN IS NOT TRUSTED. It was made before a slot wait of up to 45 minutes and is followed by a run of up to an hour. So: it is
// validated again here against the directory listing; once the slot is held it is rebuilt from scratch and every spec it says to
// serve from cache (or skip as frozen) must still be cached (frozen) or it runs (the run list only grows); and after the last spec,
// STILL INSIDE THE SLOT, the same check is made again for everything this run reports as cached or frozen. Whatever no longer holds
// (a failure recorded for it meanwhile, an input edited, a frozen rule that stopped applying) is run by this run itself, once, before
// it lets go of the slot -- the run list only grows -- so the line printed at the end is never green over evidence that no longer
// matches. It is `stale plan: …; re-run verify` and exit 1 only for what running a spec cannot fix: a spec added or deleted meanwhile
// (the inventory must equal the listing at all three moments), a re-plan that cannot be made, or a run that no longer holds a slot
// when the last check is due. A spec that is run for that reason and fails fails the run as any spec does.
// OTHER SESSIONS. The pass cache and the attempt ledger are machine-wide, so two sessions often run the same specs at once. From the
// slot on, another attempt of a spec this run already holds a pass for that has BEGUN but not ended (or ended in a pass) is NOT a reason
// to distrust that pass (makePlan's `ignoreRunning`): it proves nothing against it, and the moment it ends in a failure the ledger's
// revocation (a failure after the pass started) applies and this run executes the spec itself. We do not wait for the other attempt's
// END: that is unbounded for a spec that takes minutes, and the revocation rule already gives the same safety. The first look, the plan
// made before the slot, still refuses a spec with a running attempt (it simply runs), so the conservative rule stays where nothing is held.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cacheDir, newAttemptId, pruneLedger, readLedger } from './lib/sql-arms-attempts.mjs'
import {
  CACHE_FORMAT,
  CACHE_SHARED_INPUTS,
  clearCache,
  fingerprintFiles,
  imageIdOf,
  listSpecs,
  makePlan,
  prunePasses,
  publishPass,
  specKey,
  traceSpec,
  validatePlan,
} from './lib/sql-arms-cache.mjs'
import { release as releaseLock, tryAcquire } from './pipeline/lib/locks.mjs'
import { currentBranch } from './lib/sql-arms-deps.mjs'
import { runSpecs } from './lib/sql-arms-run-all.mjs'
import { SlotTimeoutError, createTicket, deferToTickets, parallelConfig, slotConfig, tryTakeExtra } from './lib/sql-arms-slots.mjs'
import { sqlArmsPermissions } from './lib/sql-arms-step.mjs'

const DEFAULT_RUNNER = fileURLToPath(new URL('./verify-sql-arms.mjs', import.meta.url))
const SPEC_DIR = 'scripts/sql-arms'
const USAGE = [
  'usage: node scripts/verify-sql-arms-cached.mjs --make-plan --base <40-hex> [--frozen-skip] [--read] [--publish]',
  '       node scripts/verify-sql-arms-cached.mjs --plan <file>',
  '       node scripts/verify-sql-arms-cached.mjs --clear [--ledger]',
  '       node scripts/verify-sql-arms-cached.mjs --hand [--base <ref>]',
].join('\n')

/** A plan that no longer matches the world; the run stops with exit 1 and tells the caller to plan again. */
export class StalePlanError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StalePlanError'
  }
}

const HAND_PLAN_FILE = '.verify/sql-arms-hand-plan.json'
const DEFAULT_BRANCH = 'main'
const inCi = (env) => env.CI !== undefined && env.CI !== ''

/**
 * The scheduler config for runSpecs, or undefined (=> the sequential loop) in CI. `solo(name)` is read at scheduling time, after the
 * re-plan that follows the slot wait. Throws RangeError for a bad SQLARMS_PARALLEL.
 * Also the priority hooks (Item 3): while someone else's priority ticket is live no extra lease is taken, and the run may give up its
 * idle run slot between specs. `afterRequeue` re-keys the plan when the run gets a slot again after such a yield.
 * @param {{ env: Record<string, string | undefined>, slot: { slots: number }, lockOpts?: object, locks?: { tryAcquire: Function, release: Function }, solo: (name: string) => boolean, retryMs?: number, afterRequeue?: () => Promise<void>, yieldWaitMs?: number }} o
 */
export function parallelFor({ env, slot, lockOpts = {}, locks = { tryAcquire, release: releaseLock }, solo, retryMs, afterRequeue, yieldWaitMs }) {
  if (inCi(env)) return undefined
  const max = parallelConfig(env)
  const liveTicket = deferToTickets({ lockOpts, env })
  return {
    max,
    solo,
    ...(retryMs === undefined ? {} : { retryMs }),
    ...(yieldWaitMs === undefined ? {} : { yieldWaitMs }),
    ...(afterRequeue ? { afterRequeue } : {}),
    beforeExtraLease: () => liveTicket() === null,
    onWorkerIdle: () => liveTicket() !== null,
    extra: {
      tryTake: () => tryTakeExtra({ locks, slots: slot.slots, lockOpts }),
      release: (lease) => locks.release(lease.lock),
    },
  }
}
/** A priority ticket is only for a run whose single spec has historically finished within this many seconds. */
export const PRIORITY_MAX_SECS = 120

/**
 * How long `spec` took last time, in seconds, or null when unknown: the newest `secs` among its pass files in the cache directory,
 * else the newest completed (pass or fail) attempt in the ledger (endedAt - startedAt). A scheduling estimate, not a bound.
 * @param {string} spec
 * @param {{ env?: Record<string, string | undefined>, now?: () => number }} [o]
 * @returns {Promise<number | null>}
 */
export async function lastKnownSecs(spec, { env = process.env, now = Date.now } = {}) {
  let best = null
  try {
    const dir = path.join(cacheDir(env), 'passes')
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      try {
        const e = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
        const at = Date.parse(e?.passedAt)
        if (e?.spec === spec && Number.isFinite(at) && typeof e.secs === 'number' && Number.isFinite(e.secs) && e.secs >= 0 && (best === null || at > best.at)) best = { at, secs: e.secs }
      } catch { /* a malformed pass file says nothing */ }
    }
  } catch { /* no pass directory */ }
  if (best) return best.secs
  const ledger = await readLedger(spec, { env, now })
  if (!ledger.ok) return null
  let newest = null
  for (const r of Object.values(ledger.records ?? {})) {
    if (r?.outcome !== 'pass' && r?.outcome !== 'fail') continue
    const end = Date.parse(r.endedAt ?? '')
    const start = Date.parse(r.startedAt ?? '')
    if (Number.isFinite(end) && Number.isFinite(start) && end >= start && (newest === null || end > newest.end)) newest = { end, secs: (end - start) / 1000 }
  }
  return newest ? newest.secs : null
}

/**
 * The spec a run should hold a priority ticket for, or null: exactly ONE spec to run in the pre-slot plan (solo or not) whose last
 * known duration is at most PRIORITY_MAX_SECS. Unknown duration => not eligible. Never in CI.
 */
export async function priorityCandidate(plan, { env = process.env, now = Date.now } = {}) {
  if (inCi(env) || plan?.run?.length !== 1) return null
  const spec = plan.run[0].name
  const secs = await lastKnownSecs(spec, { env, now })
  return secs !== null && secs <= PRIORITY_MAX_SECS ? spec : null
}

const nowMs = (now) => (typeof now === 'function' ? now() : now ?? Date.now())

/** HEAD sha and branch name of the checkout at `root`, 'unknown' for what git cannot say (provenance only). */
function gitInfo(root) {
  const ask = (args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10_000 })
    return r.error || r.status !== 0 ? 'unknown' : String(r.stdout).trim() || 'unknown'
  }
  return { head: ask(['rev-parse', 'HEAD']), branch: ask(['rev-parse', '--abbrev-ref', 'HEAD']) }
}

/** `inventory changed: +a.mjs -b.mjs` when the two lists differ (the wording validatePlan uses), else null. */
function inventoryDrift(planned, listed) {
  const added = listed.filter((n) => !planned.includes(n)).sort()
  const removed = planned.filter((n) => !listed.includes(n)).sort()
  return added.length === 0 && removed.length === 0 ? null : `inventory changed: ${[...added.map((n) => `+${n}`), ...removed.map((n) => `-${n}`)].join(' ')}`
}

/**
 * Run a plan. Returns the process exit code (it never exits the process itself).
 * @param {{
 *   plan: any, root?: string, runnerEntry?: string, env?: Record<string, string | undefined>,
 *   now?: number | (() => number),
 *   deps?: Record<string, any>,   // tests: listSpecs, traceSpec, imageIdOf, sharedInputs, gitInfo (+ makePlan's listChanged / frozenProofs /
 *                                 // frozenShared) and the slot library's `slot` ({ slots, waitMs, pollMs }) and `lockOpts` ({ dir })
 * }} o
 * @returns {Promise<number>}
 */
export async function runPlan({ plan, root = process.cwd(), runnerEntry = DEFAULT_RUNNER, env = process.env, now, deps = {} }) {
  if (inCi(env)) {
    console.error('verify-sql-arms-cached: CI is set — the local result cache is never used in CI')
    return 2
  }
  const d = { listSpecs, traceSpec, imageIdOf, sharedInputs: CACHE_SHARED_INPUTS, gitInfo, ...deps }
  const clock = () => nowMs(now)

  // 1. VALIDATE against the directory listing, independently of whoever made the plan.
  let listing
  try {
    listing = d.listSpecs(root)
  } catch (e) {
    console.error(`cannot list ${SPEC_DIR}: ${e.message}`)
    return 1
  }
  const flags = plan?.flags
  const problems =
    flags && typeof flags === 'object' && ['frozenSkip', 'read', 'publish'].every((k) => typeof flags[k] === 'boolean')
      ? validatePlan(plan, { inventory: listing, flags })
      : ['plan has no flags (frozenSkip, read, publish)']
  if (problems.length > 0) {
    console.error('verify-sql-arms-cached: the plan is invalid:')
    for (const p of problems) console.error(`  - ${p}`)
    return 1
  }

  // 2. STATE. `cached` and `frozen` only ever shrink, `runKeys` (the key each run spec was planned under, null = uncacheable) only grows.
  const cached = new Map(plan.cached.map((row) => [row.name, row]))
  const frozen = new Set(plan.frozen)
  const runKeys = new Map(plan.run.map((r) => [r.name, r.key]))
  const whyNot = new Map(plan.run.map((r) => [r.name, r.why]))
  const ids = new Map()
  const planDeps = deps
  // ignoreRunning: only ever asked once the plan's passes are in hand (see the header, OTHER SESSIONS)
  const replan = () => makePlan({ root, base: plan.base, flags, env, now, deps: planDeps, ignoreRunning: true })
  const index = (fresh) => ({
    cached: new Map(fresh.cached.map((row) => [row.name, row])),
    run: new Map(fresh.run.map((row) => [row.name, row])),
    frozen: new Set(fresh.frozen),
  })

  // which run specs must run alone (spec Item 2); unknown => alone. Refreshed by the re-plan below.
  const soloOf = new Map(plan.run.map((r) => [r.name, r.solo !== false]))
  const isSolo = (name) => soloOf.get(name) !== false

  let slot
  let parallel
  try {
    slot = d.slot ?? slotConfig(env)
    parallel = parallelFor({ env, slot, lockOpts: d.lockOpts ?? {}, locks: d.locks, solo: isSolo, retryMs: d.parallelRetryMs, afterRequeue: () => refreshKeys(), yieldWaitMs: d.yieldWaitMs })
  } catch (e) {
    console.error(e.message)
    return 2
  }

  // The slot was given up to a priority ticket and got again: a spec edited during the park is keyed afresh. Only `runKeys` and the solo
  // flags are refreshed (the cached/frozen shrink of afterSlot is not repeated: nothing cached is served from here on).
  const refreshKeys = async () => {
    let fresh
    try {
      fresh = await replan()
    } catch (e) {
      throw new StalePlanError(`cannot re-plan: ${e.message}`)
    }
    const drift = inventoryDrift(plan.inventory, fresh.inventory)
    if (drift) throw new StalePlanError(drift)
    const now_ = index(fresh)
    for (const name of [...runKeys.keys()]) {
      const row = now_.run.get(name) ?? now_.cached.get(name)
      if (row) runKeys.set(name, row.key)
      soloOf.set(name, now_.run.get(name)?.solo !== false)
    }
  }

  /** A spec that was to be served from cache (or skipped) runs instead, under the key it has now (null = uncacheable). */
  const moveToRun = (now_, name, why) => {
    const row = now_.run.get(name) ?? now_.cached.get(name)
    runKeys.set(name, row ? row.key : null)
    soloOf.set(name, now_.run.get(name)?.solo !== false)
    whyNot.set(name, now_.run.get(name)?.why ?? why)
    console.log(`replanned: ${name} now runs (${whyNot.get(name)})`)
  }

  // 3. AFTER THE SLOT IS HELD, before any spec starts: plan again. Whatever is no longer provably cached (or frozen) runs instead.
  let ticket = null // the priority ticket of a short single-spec run, dropped the moment it holds a slot (or fails, or is interrupted)
  const afterSlot = async () => {
    ticket?.remove()
    let fresh
    try {
      fresh = await replan()
    } catch (e) {
      throw new StalePlanError(`cannot re-plan: ${e.message}`)
    }
    const drift = inventoryDrift(plan.inventory, fresh.inventory)
    if (drift) throw new StalePlanError(drift)
    const now_ = index(fresh)
    for (const name of [...cached.keys()]) {
      const row = now_.cached.get(name)
      if (row) cached.set(name, row)
      else {
        cached.delete(name)
        moveToRun(now_, name, now_.frozen.has(name) ? 'it is now frozen-skipped' : 'no longer cached')
      }
    }
    for (const name of [...frozen]) {
      if (now_.frozen.has(name)) continue
      frozen.delete(name)
      moveToRun(now_, name, 'no longer frozen-skipped')
    }
    // a spec planned to run stays in the run list, under the key it has NOW (an edit while queued must not make its pass unpublishable)
    for (const name of [...runKeys.keys()]) {
      const row = now_.run.get(name) ?? now_.cached.get(name)
      if (row) runKeys.set(name, row.key)
      soloOf.set(name, now_.run.get(name)?.solo !== false) // a spec that became timing-sensitive while queued now runs alone
    }
  }

  // 3b. AFTER THE LAST LISTED SPEC, still holding the slot: the same check for what is still served from cache or skipped. What fails it
  // is run now (runSpecs asks again after each batch). `checked` = the last answer found nothing wrong, so no check is owed after the
  // slot; `problem` = what running a spec cannot fix (inventory drift, no re-plan): reported as a stale plan, after the failure replay.
  let checked = false
  let problem = null
  const afterSpecs = async () => {
    checked = false
    let listed = null
    try { listed = d.listSpecs(root) } catch (e) { problem = [`cannot list ${SPEC_DIR}: ${e.message}`] }
    if (listed === null) return []
    const drift = inventoryDrift(plan.inventory, listed)
    if (drift) { problem = [drift]; return [] }
    if (cached.size === 0 && frozen.size === 0) { checked = true; return [] }
    let fresh
    try {
      fresh = await replan()
    } catch (e) {
      problem = [`cannot re-plan: ${e.message}`]
      return []
    }
    const again = inventoryDrift(plan.inventory, fresh.inventory)
    if (again) { problem = [again]; return [] }
    const now_ = index(fresh)
    const more = []
    for (const [name, row] of [...cached]) {
      const f = now_.cached.get(name)
      if (f && f.key === row.key) continue // still the same evidence
      cached.delete(name)
      more.push(name)
      moveToRun(now_, name, f ? 'its inputs changed' : 'no longer cached')
    }
    for (const name of [...frozen]) {
      if (now_.frozen.has(name)) continue
      frozen.delete(name)
      more.push(name)
      moveToRun(now_, name, 'no longer frozen-skipped')
    }
    checked = more.length === 0
    return more
  }

  const skip = (name) => {
    const row = cached.get(name)
    if (row) return `CACHED  ${name}  (passed ${String(row.passedAt).slice(0, 10)} on ${row.branch}@${String(row.head).slice(0, 7)})`
    if (frozen.has(name)) return `SKIP  frozen  ${name}  (inputs unchanged since ${String(plan.base).slice(0, 7)})`
    return null
  }

  const beforeSpec = (name) => {
    const id = newAttemptId()
    ids.set(name, id)
    return ['--attempt-id', id]
  }

  // 4. PUBLISH, right after each spec. Every condition of spec §2 must hold; any doubt is "not cached" and never fails the run.
  const onResult = async ({ name, ok, secs }) => {
    if (!ok || !plan.flags.publish) return
    try {
      const preKey = runKeys.get(name)
      if (preKey == null) throw new Error(whyNot.get(name) ?? 'no key could be computed before the run')
      const id = ids.get(name)
      const ledger = await readLedger(name, { env, now: clock })
      if (!ledger.ok) throw new Error(`attempt ledger unavailable: ${ledger.why}`)
      const rec = ledger.records[id]
      if (!rec) throw new Error(`no ledger record for attempt ${id}`)
      if (rec.outcome !== 'pass') throw new Error(`ledger record says ${rec.outcome}, not pass`)
      if (!Number.isSafeInteger(rec.startSeq) || !Number.isSafeInteger(rec.endSeq)) throw new Error('ledger record has no sequence numbers')
      const sharedPrints = fingerprintFiles(root, d.sharedInputs, { stripComments: true })
      const post = specKey(name, { root, trace: await d.traceSpec(name, { root }), sharedPrints, imageIdOf: d.imageIdOf })
      if (post.key === null) throw new Error(`cannot key it after the run: ${post.why}`)
      // The key holds the exportHash, so key equality is pre exportHash = post exportHash; the ledger's execHash must be that same hash.
      if (post.key !== preKey) throw new Error('something it reads changed while it ran')
      if (rec.execHash !== post.exportHash) throw new Error('the SQL the runner executed differs from the exported arms (execHash is not exportHash)')
      const git = d.gitInfo(root)
      publishPass(
        {
          v: CACHE_FORMAT,
          key: post.key,
          spec: name,
          attemptId: id,
          startSeq: rec.startSeq,
          endSeq: rec.endSeq,
          execHash: rec.execHash,
          startedAt: rec.startedAt,
          passedAt: new Date(clock()).toISOString(),
          head: git.head,
          branch: git.branch,
          worktree: root,
          image: post.image,
          node: { version: process.version, platform: process.platform, arch: process.arch },
          inputs: post.inputs,
          exportHash: post.exportHash,
          sharedDigest: post.sharedDigest,
          secs,
        },
        { env },
      )
    } catch (e) {
      console.log(`not cached: ${name}: ${e.message}`)
    }
  }

  // 5. RUN.
  const started = Date.now()
  let result
  try {
    // Short-job priority (spec Item 3): exactly one short spec to run => a ticket before queuing, so a freed slot comes to this run first.
    const lockOpts = d.lockOpts ?? {}
    const spec = await priorityCandidate(plan, { env, now: clock })
    result = await runSpecs({
      runnerEntry,
      names: plan.inventory,
      specDir: SPEC_DIR,
      skip,
      beforeSpec,
      onResult,
      afterSlot,
      afterSpecs,
      slot,
      parallel,
      ...(d.locks ? { locks: d.locks } : {}),
      lockOpts,
      env,
      cwd: root,
      onInterrupt: () => ticket?.remove(),
      // The ticket is made only once runSpecs has installed its SIGINT/SIGTERM/SIGHUP handlers: a ticket is visible to other processes the
      // moment it is written, and a signal before the handlers exist kills the run with the default action and strands the ticket.
      afterHandlers: () => { if (spec !== null) ticket = createTicket({ spec, lockOpts, env }) },
      ...(d.runInternals ? { internals: d.runInternals } : {}), // tests
    })
  } catch (e) {
    if (e instanceof StalePlanError) {
      console.error(`stale plan: ${e.message}; re-run verify`)
      return 1
    }
    if (e instanceof SlotTimeoutError) {
      const ran = e.executed ?? 0
      console.error(ran > 0
        ? `${e.message}\n(${ran} spec${ran === 1 ? '' : 's'} ran before the run lost its slot — re-run verify to finish the rest, or raise SQLARMS_SLOT_WAIT_MIN)`
        : `${e.message}\n(no spec ran — re-run when the machine is quieter, or raise SQLARMS_SLOT_WAIT_MIN)`)
      return 1
    }
    throw e
  } finally {
    ticket?.remove()
  }
  const { failures, executed, skipped } = result

  // ZERO EXECUTED is a failure, worded as the runner words it: serving everything from cache proves nothing new, and the step module
  // never calls this with an empty run list (it skips the step instead).
  if (executed === 0) {
    console.error(`no specs left to execute in ${SPEC_DIR}/ (${skipped} skipped) — refusing to report success`)
    return 1
  }

  // 6. What this run reports as cached or frozen was re-checked inside the slot (afterSpecs) and whatever failed that check has run. Left to
  // do here: report what running cannot fix, and make the check the slot no longer allowed (a run that gave its slot up and did not get
  // it back). The directory listing is looked at once more either way (a cheap read).
  const stale = problem ?? (await revalidate())

  for (const f of failures) {
    console.error(`\n${'='.repeat(72)}\nFAILED: ${f.name} (exit ${f.status})\n${'='.repeat(72)}`)
    console.error(f.out.trimEnd())
  }
  await tidy()
  if (stale.length > 0) {
    console.error(`stale plan: ${stale.join('; ')}; re-run verify`)
    return 1
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(0)
  // X/Y is passed/EXECUTED; cached and frozen specs are counted apart so a green line cannot hide how much did not run.
  console.log(`\n${executed - failures.length}/${executed} executed specs passed in ${elapsed}s (${cached.size} cached, ${frozen.size} frozen).`)
  return failures.length > 0 ? 1 : 0

  async function revalidate() {
    let listed
    try {
      listed = d.listSpecs(root)
    } catch (e) {
      return [`cannot list ${SPEC_DIR}: ${e.message}`]
    }
    const drift = inventoryDrift(plan.inventory, listed)
    if (drift) return [drift]
    if (checked || (cached.size === 0 && frozen.size === 0)) return []
    let fresh
    try {
      fresh = await replan()
    } catch (e) {
      return [`cannot re-plan: ${e.message}`]
    }
    const again = inventoryDrift(plan.inventory, fresh.inventory)
    if (again) return [again]
    const now_ = index(fresh)
    const problems = []
    for (const [name, row] of cached) {
      const f = now_.cached.get(name)
      if (!f) problems.push(`${name} (${now_.run.get(name)?.why ?? 'no longer cached'})`)
      else if (f.key !== row.key) problems.push(`${name} (its inputs changed)`)
    }
    for (const name of frozen) if (!now_.frozen.has(name)) problems.push(`${name} (${now_.run.get(name)?.why ?? 'no longer frozen-skipped'})`)
    return problems
  }

  async function tidy() {
    try { prunePasses({ env, now: clock }) } catch { /* housekeeping only */ }
    for (const name of plan.inventory) {
      try { await pruneLedger(name, { env, now: clock }) } catch { /* housekeeping only */ }
    }
  }
}

/** stdout of `git <args>` in `root`, or null when git fails or prints nothing. */
function gitOut(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000 })
  if (r.error || r.status !== 0) return null
  return String(r.stdout).trim() || null
}

/**
 * `--hand`: plan and run the arms through the cache the way a full local verify does, for a person at a keyboard. Returns the exit code.
 * @param {{ base?: string, root: string, runnerEntry: string, env: Record<string, string | undefined>, deps: Record<string, any> }} o
 */
async function hand({ base: baseArg, root, runnerEntry, env, deps }) {
  const fail = (m) => {
    console.error(`verify-sql-arms-cached: ${m}`)
    return 2
  }
  if (env.SQLARMS_CACHE === 'off') {
    return fail('SQLARMS_CACHE=off switches the result cache off. Run `npm run verify:sql-arms -- --all` for a run without it, or unset SQLARMS_CACHE.')
  }
  let base
  if (baseArg !== undefined) {
    if (baseArg.startsWith('-')) return fail(`--base needs a ref, got ${JSON.stringify(baseArg)}`)
    base = gitOut(root, ['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`])
    if (base === null || !/^[0-9a-f]{40}$/.test(base)) return fail(`--base ${JSON.stringify(baseArg)} is not a commit in this repository`)
  } else {
    base = gitOut(root, ['merge-base', `origin/${DEFAULT_BRANCH}`, 'HEAD'])
    if (base === null || !/^[0-9a-f]{40}$/.test(base)) {
      return fail(`cannot find the merge-base of origin/${DEFAULT_BRANCH} and HEAD (fetch origin, or pass --base <ref>)`)
    }
  }
  const branch = (deps.branchOf ?? currentBranch)({ cwd: root })
  // The SAME rules verify applies (spec §3); never copied here.
  const perms = sqlArmsPermissions({ mode: 'full', env, mergeBase: base, branch, defaultBranch: DEFAULT_BRANCH })
  if (!perms.wrapper) return fail(`the cache cannot be used here (branch ${JSON.stringify(branch)}, base ${base.slice(0, 7)}); run \`npm run verify:sql-arms -- --all\` instead`)
  const flags = { frozenSkip: perms.frozenSkip, read: perms.read, publish: perms.publish }
  let plan
  try {
    plan = await makePlan({ root, base, flags, env, deps })
  } catch (e) {
    return fail(`cannot make a plan: ${e.message}`)
  }
  try {
    fs.mkdirSync(path.join(root, path.dirname(HAND_PLAN_FILE)), { recursive: true })
    fs.writeFileSync(path.join(root, HAND_PLAN_FILE), `${JSON.stringify(plan)}\n`)
  } catch (e) {
    console.error(`verify-sql-arms-cached: cannot write ${HAND_PLAN_FILE}: ${e.message}`)
    return 1
  }
  const n = plan.inventory.length, c = plan.cached.length, f = plan.frozen.length, m = plan.run.length
  console.log(`planned: ${c} of ${n} specs cached, ${f} frozen; running ${m}`)
  if (m === 0) {
    // Nothing to run, so runPlan's validation is skipped: check the plan against a FRESH listing here (as planStep does), since makePlan
    // read the inventory before its async tracing and ledger reads and a spec added meanwhile would otherwise be reported as passing.
    let listing
    try {
      listing = (deps.listSpecs ?? listSpecs)(root)
    } catch (e) {
      console.error(`verify-sql-arms-cached: cannot list ${SPEC_DIR}: ${e.message}`)
      return 1
    }
    const problems = validatePlan(plan, { inventory: listing, flags })
    if (problems.length === 0 && plan.base !== base) problems.push(`plan base ${JSON.stringify(plan.base)} is not the merge-base ${base}`)
    if (problems.length > 0) {
      console.error('verify-sql-arms-cached: the plan is invalid:')
      for (const p of problems) console.error(`  - ${p}`)
      return 1
    }
    console.log(`all ${n} specs cached or frozen`)
    return 0
  }
  return runPlan({ plan, root, runnerEntry, env, deps })
}

/**
 * The command line. Returns the exit code.
 * @param {{ argv?: string[], env?: Record<string, string | undefined>, root?: string, runnerEntry?: string, deps?: Record<string, any> }} [o]
 */
export async function main({ argv = process.argv.slice(2), env = process.env, root = process.cwd(), runnerEntry = DEFAULT_RUNNER, deps = {} } = {}) {
  if (inCi(env)) {
    console.error('verify-sql-arms-cached: CI is set — the local result cache is never used in CI')
    return 2
  }
  const usage = (m) => {
    console.error(`verify-sql-arms-cached: ${m}\n${USAGE}`)
    return 2
  }
  const modes = argv.filter((a) => a === '--make-plan' || a === '--plan' || a === '--clear' || a === '--hand')
  if (modes.length !== 1) return usage(modes.length === 0 ? 'give one of --make-plan, --plan, --clear or --hand' : 'give only one of --make-plan, --plan, --clear and --hand')
  const mode = modes[0]
  const takes = { '--make-plan': ['--base'], '--plan': [], '--clear': [], '--hand': ['--base'] }
  const valueFlags = new Set([...takes[mode], ...(mode === '--plan' ? ['--plan'] : [])])
  const boolFlags = new Set(mode === '--make-plan' ? ['--make-plan', '--frozen-skip', '--read', '--publish'] : mode === '--clear' ? ['--clear', '--ledger'] : mode === '--hand' ? ['--hand'] : [])
  const values = {}
  const seen = new Set()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (boolFlags.has(a)) seen.add(a)
    else if (valueFlags.has(a)) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return usage(`${a} needs a value`)
      values[a] = v
      i++
    } else return usage(`unexpected argument ${JSON.stringify(a)}`)
  }

  if (mode === '--clear') {
    try {
      await clearCache({ env, ledger: seen.has('--ledger') })
    } catch (e) {
      console.error(`verify-sql-arms-cached: cannot clear the cache: ${e.message}`)
      return 1
    }
    console.log(seen.has('--ledger') ? 'cleared the pass store and the attempt ledger' : 'cleared the pass store (the attempt ledger is kept)')
    return 0
  }

  if (mode === '--hand') return hand({ base: values['--base'], root, runnerEntry, env, deps })

  if (mode === '--make-plan') {
    if (!/^[0-9a-f]{40}$/.test(values['--base'] ?? '')) return usage('--make-plan needs --base <40 lowercase hex characters>')
    try {
      const plan = await makePlan({ root, base: values['--base'], flags: { frozenSkip: seen.has('--frozen-skip'), read: seen.has('--read'), publish: seen.has('--publish') }, env, deps })
      console.log(JSON.stringify(plan))
      return 0
    } catch (e) {
      console.error(`verify-sql-arms-cached: cannot make a plan: ${e.message}`)
      return 2
    }
  }

  // --plan <file>
  let text
  try {
    text = fs.readFileSync(path.resolve(root, values['--plan']), 'utf8')
  } catch (e) {
    console.error(`verify-sql-arms-cached: cannot read the plan file ${values['--plan']}: ${e.message}`)
    return 1
  }
  let plan
  try {
    plan = JSON.parse(text)
  } catch (e) {
    console.error(`verify-sql-arms-cached: malformed plan file ${values['--plan']}: ${e.message}`)
    return 1
  }
  return runPlan({ plan, root, runnerEntry, env, deps })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main())
}
