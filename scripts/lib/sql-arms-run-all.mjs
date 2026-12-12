// The loop behind `verify-sql-arms.mjs --all`: take a machine-wide slot, run each spec as its own runner child one after
// another, print a PASS / FAIL / SKIP line for each, and forward an interrupt to the child that is running. A RUNNER LIB
// (scripts/verify-sql-arms.mjs imports it): node builtins, existing sql-arms libs and scripts/pipeline/lib/locks.mjs only, and
// no fs of its own.
//
// WHY A LIB. The local result cache (docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md) runs only the specs
// whose cached pass is not valid, through this same loop, so the slot queue, the signal forwarding and the log lines are
// written once. What stays with the CALLER (the runner's `--all` block): listing the spec directory, the zero-specs and
// zero-executed refusals, the frozen-proof decision, `--shard` (planRun, the shard line, the "nothing to execute" exit), the
// failure replay at the bottom, the summary line and the exit code. This function knows nothing about shards or frozen
// proofs: it runs exactly `names`, in order, and asks `skip` about each.

import path from 'node:path'
import process from 'node:process'
import { release, tryAcquire } from '../pipeline/lib/locks.mjs'
import { createExec, installInterruptHandlers } from './sql-arms-exec.mjs'
import { failureGist } from './sql-arms-sentinel.mjs'
import { SlotTimeoutError, withSqlArmsSlot } from './sql-arms-slots.mjs'

/** The bound on waiting for children to close after an interrupt (or after a scheduler error) before the parent gives up on them. */
export const SETTLE_MS = 45_000
/** How often a run that is below its concurrency limit looks again for a free extra slot. */
export const EXTRA_RETRY_MS = 20_000
/** How many times ONE run may give up its idle slot to a priority ticket (short-job priority). */
export const MAX_YIELDS = 3
/** How long a run that gave up its last slot waits for the ticket to clear before it re-queues anyway. */
export const YIELD_WAIT_MS = 5 * 60_000
/** How many times `afterSpecs` is asked for more specs to run once the listed ones are done (each answer shrinks what it can still ask for). */
export const MAX_AFTER_ROUNDS = 3

/**
 * @typedef {{
 *   max: number,                                           // specs in flight at once in THIS run (the run's own slot + max-1 leases)
 *   solo: (name: string) => boolean,                       // true => runs alone, after the batch
 *   extra: { tryTake: () => any, release: (lease: any) => void },   // tryTake is one non-blocking pass: a lease or null
 *   beforeExtraLease?: () => boolean,                      // hook (priority tickets): false => a live ticket exists: no extra lease now
 *   onWorkerIdle?: () => boolean | void,                   // hook: a spec just finished; true => yield the idle run slot if a ticket is live
 *   afterRequeue?: () => void | Promise<void>,             // runs each time the slot is held AGAIN after a yield (refresh the plan's keys)
 *   maxYields?: number,                                    // default MAX_YIELDS
 *   yieldWaitMs?: number,                                  // default YIELD_WAIT_MS
 *   retryMs?: number,                                      // how often to look again for a free extra slot (default EXTRA_RETRY_MS)
 * }} Parallel
 */

// afterSpecs: runs while the slot is STILL held, after the last listed spec, and answers the names to run as well (the cached wrapper: specs
// whose cached pass stopped holding meanwhile). It is asked again after each batch, at most MAX_AFTER_ROUNDS times, until it answers [].
// Not called when the run was interrupted or failed to schedule, or when the run no longer holds a slot (it yielded and was not re-queued);
// the caller must still check what it relied on then.
/**
 * @param {{
 *   runnerEntry: string,                          // absolute path of scripts/verify-sql-arms.mjs
 *   names: string[],                              // spec file names in run order
 *   specDir?: string,                             // default 'scripts/sql-arms' (relative to `cwd`)
 *   skip?: (name: string) => string | null,       // non-null => printed as that SKIP line, not executed
 *   beforeSpec?: (name: string) => string[] | Promise<string[]>,   // extra runner args, e.g. ['--attempt-id', id]
 *   onResult?: (r: { name: string, ok: boolean, code: number, secs: number, out: string, extraArgs: string[] }) => void | Promise<void>,
 *   afterSlot?: () => void | Promise<void>,       // runs once the slot is held, before the first spec; a throw stops the run
 *   afterSpecs?: () => string[] | Promise<string[]>,   // inside the slot, after the last spec: more names to run (see afterSpecs below)
 *   slot: object,                                 // slotConfig() result ({ slots, waitMs })
 *   locks?: { tryAcquire: Function, release: Function },   // the pipeline lock library (injectable for tests)
 *   lockOpts?: object,                            // passed to tryAcquire (tests give a temp `dir`)
 *   env?: NodeJS.ProcessEnv,                      // the children's environment (default process.env)
 *   cwd?: string,                                 // the children's working directory (default process.cwd())
 *   parallel?: Parallel,                          // absent => the sequential loop below, unchanged (CI, plain `--all`)
 *   defer?: (() => { pid: number } | null) | null,   // withSqlArmsSlot's deferral to priority tickets: undefined = the default, null = none
 *   afterHandlers?: () => void,                   // runs synchronously once the signal handlers are installed, before anything queues (the cached wrapper makes its ticket here)
 *   onInterrupt?: () => void,                     // runs synchronously first on SIGINT/SIGTERM/SIGHUP (the cached wrapper drops its ticket)
 *   internals?: { createExec?: typeof createExec, installInterruptHandlers?: typeof installInterruptHandlers, settleMs?: number, sleep?: (ms: number) => Promise<void>, now?: () => number },   // tests
 * }} opts
 * @returns {Promise<{ failures: { name: string, out: string, status: number }[], executed: number, skipped: number }>}
 * Throws SlotTimeoutError (with `executed` = specs that ran before the run lost its slot). `afterSlot` throwing stops before the first spec, releases the slot and rethrows.
 */
export async function runSpecs({
  runnerEntry,
  names,
  specDir = path.join('scripts', 'sql-arms'),
  skip = () => null,
  beforeSpec,
  onResult,
  afterSlot,
  afterSpecs,
  slot,
  locks = { tryAcquire, release },
  lockOpts = {},
  env = process.env,
  cwd = process.cwd(),
  parallel,
  defer,
  afterHandlers,
  onInterrupt,
  internals = {},
}) {
  // A signal is forwarded to the running spec as SIGTERM — never SIGKILL, which
  // would skip the spec's own container cleanup — and the parent exits 130 once
  // it has finished (bounded, so a wedged child cannot hold the parent forever).
  const settleMs = internals.settleMs ?? SETTLE_MS
  const specs = (internals.createExec ?? createExec)({ killSignal: 'SIGTERM' })
  // Parallel runs only: leases of the extra slots, child -> lease (`pending`: taken, child not spawned yet). A lease is released when
  // ITS CHILD HAS CLOSED, never from the awaited run() promise (which never settles on an interrupt).
  const leases = new Map()
  const pending = new Set()
  const sched = { stopping: false }
  const releaseLease = (lease) => {
    try { parallel?.extra.release(lease) } catch (e) { console.error(`sql-arms: could not release a slot lease: ${e instanceof Error ? e.message : e}`) }
  }
  const releaseLeftovers = () => {
    for (const lease of [...leases.values(), ...pending]) releaseLease(lease)
    leases.clear()
    pending.clear()
  }
  ;(internals.installInterruptHandlers ?? installInterruptHandlers)({
    exec: specs,
    cleanup: async () => {
      sched.stopping = true // synchronously with the signal: nothing new is scheduled or leased from here on
      try { onInterrupt?.() } catch { /* a ticket that cannot be removed expires on its own */ }
      await Promise.race([specs.settled(), new Promise((r) => setTimeout(r, settleMs).unref())])
      // a child still alive past the bound is the dead-PID reclaim case (the lock library reclaims its slot)
      if (specs.inFlightPids().length > 0) console.error(`sql-arms: ${specs.inFlightPids().length} spec process(es) still running after ${settleMs / 1000}s; releasing their slots`)
      releaseLeftovers()
    },
  })
  afterHandlers?.()

  const failures = []
  let executed = 0
  let skipped = 0
  // At most SQLARMS_SLOTS (default 2) `--all` runs on this machine at once; the rest queue for a slot
  // (scripts/lib/sql-arms-slots.mjs — why: 7–9 parallel runs on 2026-10-12 timed out with zero failing arms).
  const clock = { ...(internals.sleep ? { sleep: internals.sleep } : {}), ...(internals.now ? { now: internals.now } : {}) }
  const slotOpts = { locks, lockOpts, env, ...slot, ...clock }
  // base = the run's own slot (the one withSqlArmsSlot holds). A yielding parallel run gives it up early via releaseSlot.
  const base = { held: false, release: () => {} }
  try {
    await withSqlArmsSlot(async (_slotName, handle) => {
      base.held = true
      base.release = handle.releaseSlot
      // Awaited INSIDE the slot and before anything runs: a caller that finds its plan stale only once it holds the slot
      // throws here, and no spec has started.
      if (afterSlot) await afterSlot()
      if (parallel) {
        await runParallel()
        return
      }
      const runOne = async (name) => {
        const extraArgs = beforeSpec ? await beforeSpec(name) : []
        const rel = path.join(specDir, name)
        const t0 = Date.now()
        const r = await specs.run(process.execPath, [runnerEntry, rel, ...extraArgs], { env, cwd })
        const secs = (Date.now() - t0) / 1000
        const ok = r.code === 0
        executed++
        const out = `${r.stdout}${r.stderr}`
        if (!ok) failures.push({ name, out, status: r.code })
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(secs.toFixed(0)).padStart(3)}s  ${name}`)
        // why, right away: a run killed at verify's step cap never reaches the full replay below
        if (!ok) for (const line of failureGist(out)) console.log(`      ${line}`)
        if (onResult) await onResult({ name, ok, code: r.code, secs, out, extraArgs })
      }
      for (const name of names) {
        const skipLine = skip(name)
        if (skipLine !== null) {
          console.log(skipLine)
          skipped++
          continue
        }
        await runOne(name)
      }
      // Still inside the slot: whatever the caller says no longer holds runs now, one after another.
      if (afterSpecs && !sched.stopping) {
        for (let round = 0; round < MAX_AFTER_ROUNDS; round++) {
          const more = await afterSpecs()
          if (more.length === 0) break
          for (const name of more) {
            if (sched.stopping) break
            await runOne(name)
          }
        }
      }
    }, { ...slotOpts, ...(defer === undefined ? {} : { defer }) })
  } catch (e) {
    if (e instanceof SlotTimeoutError) e.executed = executed
    throw e
  }
  return { failures, executed, skipped }

  // THE PARALLEL PATH (cached wrapper, CI unset). Non-solo specs first, up to `max` at once: the first uses the run's own slot, every
  // further one needs its own lease from `extra.tryTake()` (one non-blocking pass, never waits). Then the solo specs one at a time with
  // nothing else running in this run. A failing spec does not cancel its siblings. Output lines are in completion order.
  async function runParallel() {
    const queue = []
    for (const name of names) {
      const skipLine = skip(name)
      if (skipLine !== null) {
        console.log(skipLine)
        skipped++
      } else queue.push(name)
    }
    let batch = queue.filter((n) => !parallel.solo(n))
    let alone = queue.filter((n) => parallel.solo(n))
    // After a re-queue the plan's keys were refreshed (afterRequeue), so a spec's timing-sensitivity may have changed while the run was
    // parked: ask `solo` again about everything that is left. Order rules unchanged: non-solo first (in order), then solo one at a time.
    const resplit = () => {
      const left = [...batch, ...alone]
      const keep = new Set(left)
      const order = queue.filter((n) => keep.has(n))
      batch = order.filter((n) => !parallel.solo(n))
      alone = order.filter((n) => parallel.solo(n))
    }
    console.log(`sql-arms: up to ${parallel.max} specs at once (extra slots only when free)`)
    const running = new Set()
    let baseBusy = false
    let fatal = null
    // Short-job priority (Item 3): between specs a run gives up its idle run slot while a priority ticket is live. `yieldWanted` is
    // set by the onWorkerIdle hook; a yield needs a spec to have run since the slot was (re)acquired, so every acquisition makes progress.
    let yieldWanted = false
    let yields = 0
    let executedAtAcquire = executed
    const maxYields = parallel.maxYields ?? MAX_YIELDS
    const ticketLive = () => parallel.beforeExtraLease?.() === false
    const sleep = internals.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    const clockNow = internals.now ?? (() => performance.now())

    // One spec: its child, then the result. `lease` is null for the base worker.
    const start = async (name, lease) => {
      const base = lease === null
      if (base) baseBusy = true
      let child = null
      try {
        const extraArgs = beforeSpec ? await beforeSpec(name) : []
        const rel = path.join(specDir, name)
        const t0 = Date.now()
        const r = await specs.run(process.execPath, [runnerEntry, rel, ...extraArgs], {
          env,
          cwd,
          onSpawn: (c) => {
            child = c
            if (!base) { pending.delete(lease); leases.set(c, lease) }
          },
          onClose: (c) => {
            const l = leases.get(c)
            if (l !== undefined) { leases.delete(c); releaseLease(l) }
          },
        })
        const secs = (Date.now() - t0) / 1000
        const ok = r.code === 0
        executed++
        const out = `${r.stdout}${r.stderr}`
        if (!ok) failures.push({ name, out, status: r.code })
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(secs.toFixed(0)).padStart(3)}s  ${name}`)
        if (!ok) for (const line of failureGist(out)) console.log(`      ${line}`)
        if (onResult && fatal === null) await onResult({ name, ok, code: r.code, secs, out, extraArgs })
      } finally {
        if (base) baseBusy = false
        // no child was ever spawned (beforeSpec threw, or an interrupt): the lease it was taken for is not held by anyone
        if (!base && child === null && pending.delete(lease)) releaseLease(lease)
      }
    }
    const launch = (name, lease) => {
      const task = start(name, lease).then(
        () => {
          running.delete(task)
          if (sched.stopping) return
          try { if (parallel.onWorkerIdle?.() === true) yieldWanted = true } catch (e) { fatal ??= { error: e } }
        },
        (e) => { running.delete(task); fatal ??= { error: e } },
      )
      running.add(task)
    }

    // Wait for a task to end, or (when below the limit with work left) for the retry interval.
    const nextEvent = (retry) => {
      const waits = [...running]
      if (waits.length === 0) return Promise.resolve()
      let timer
      if (retry) waits.push(new Promise((r) => { timer = setTimeout(r, parallel.retryMs ?? EXTRA_RETRY_MS); timer.unref?.() }))
      return Promise.race(waits).finally(() => clearTimeout(timer))
    }

    const going = () => fatal === null && !sched.stopping
    // Yield the run's own slot: only while it is idle, a ticket is still live, a spec ran since the slot was acquired and the cap allows.
    // (An extra lease is one live child by construction, so there is never an idle lease to give up: a busy lease simply stays and, with
    // the run slot gone, is what the run carries on with.)
    const yieldSlot = () => {
      if (!yieldWanted) return
      if (!ticketLive()) { yieldWanted = false; return }
      if (!base.held || baseBusy || executed <= executedAtAcquire || yields >= maxYields) return
      yieldWanted = false
      yields++
      base.held = false
      base.release()
      console.log(`sql-arms: a priority ticket is waiting — giving up this slot between specs (yield ${yields}/${maxYields})`)
    }

    // One pass of scheduling while the run holds (or, after a yield, no longer holds) its run slot.
    // Returns 'done', or 'requeue' when specs are left but the run has no slot and nothing running.
    const schedule = async () => {
      // 1. the batch of non-solo specs, up to `max` at once
      while ((batch.length > 0 || running.size > 0) && going()) {
        while (batch.length > 0 && running.size < parallel.max && going()) {
          yieldSlot()
          if (base.held && !baseBusy) {
            launch(batch.shift(), null)
            continue
          }
          if (!base.held && running.size === 0) return 'requeue'
          if (parallel.beforeExtraLease && parallel.beforeExtraLease() === false) break
          const lease = parallel.extra.tryTake()
          if (!lease) break
          pending.add(lease)
          launch(batch.shift(), lease)
        }
        await nextEvent(batch.length > 0 && running.size < parallel.max)
      }
      // 2. the solo specs, one at a time, with nothing else running in this run (the batch has drained)
      while (alone.length > 0 && going()) {
        if (running.size > 0) {
          await nextEvent(false)
          continue
        }
        yieldSlot()
        if (!base.held) return 'requeue'
        launch(alone.shift(), null)
        while (running.size > 0 && going()) await nextEvent(false)
      }
      return 'done'
    }

    // Once the listed specs are done and the run STILL holds its run slot: run what `afterSpecs` asks for, one at a time (a full
    // stop first: the run list is only ever grown by it, and these are few). Not when the run gave its slot up and did not get it back.
    const finalRounds = async () => {
      if (!afterSpecs) return
      for (let round = 0; round < MAX_AFTER_ROUNDS && going() && base.held; round++) {
        const more = await afterSpecs()
        if (more.length === 0) return
        for (const name of more) {
          if (!going()) return
          launch(name, null)
          while (running.size > 0 && going()) await nextEvent(false)
        }
      }
    }

    // After the last slot was given up: wait (bounded) for the ticket to clear, then queue again WITHOUT deferring (the courtesy is
    // paid), refresh the plan's keys and carry on.
    const waitTicketGone = async () => {
      const limit = clockNow() + (parallel.yieldWaitMs ?? YIELD_WAIT_MS)
      while (going() && ticketLive() && clockNow() < limit) await sleep(slot.pollMs ?? 2000)
    }

    // Wait (bounded) for the children to close; SIGTERM the stragglers after the same bound. Used on a fatal error, and INSIDE the slot
    // callback of a re-queued run so its slot is never released while a child is still alive.
    const drain = async () => {
      sched.stopping = true
      const bound = () => new Promise((r) => setTimeout(r, settleMs).unref())
      await Promise.race([specs.settled(), bound()])
      if (specs.inFlightPids().length > 0) {
        specs.interrupt()
        await Promise.race([specs.settled(), bound()])
      }
      releaseLeftovers()
    }

    try {
      let again = (await schedule()) === 'requeue'
      if (!again) await finalRounds()
      while (again && going()) {
        await waitTicketGone()
        if (!going()) break
        console.log(`sql-arms: re-queuing for a slot (${batch.length + alone.length} specs left)`)
        again = await withSqlArmsSlot(async (_slotName, handle) => {
          base.held = true
          base.release = handle.releaseSlot
          executedAtAcquire = executed
          yieldWanted = false
          if (parallel.afterRequeue) await parallel.afterRequeue()
          resplit()
          let again = false
          try {
            again = (await schedule()) === 'requeue'
            if (!again) await finalRounds()
          } catch (e) {
            fatal ??= { error: e }
          }
          // fatal (a scheduler error here, or a child's task rejecting): drain BEFORE this slot is released, as the first slot does
          if (fatal !== null) await drain()
          return again
        }, { ...slotOpts, defer: null })
      }
    } catch (e) {
      fatal ??= { error: e }
    }
    if (fatal !== null) {
      // stop scheduling, let the siblings finish (SIGTERM them after the same bound), release, rethrow
      await drain()
      throw fatal.error
    }
    // interrupted: the signal handler owns the exit and the release; this path never completes normally
    if (sched.stopping) await new Promise(() => {})
    releaseLeftovers()
  }
}
