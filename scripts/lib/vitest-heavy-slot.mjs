// scripts/lib/vitest-heavy-slot.mjs
//
// Vitest globalSetup: reserve room in the heavy-check queue (heavy-slots.mjs)
// before a full local run starts, so it waits behind other sessions' tsc /
// eslint / next build / vitest instead of swapping the machine. Registered once
// at the ROOT of vitest.config.ts, so the two-project config (node + jsdom)
// makes ONE reservation per vitest process, not two.
//
// Vitest cannot be `exec`ed under the admission script (it is already running
// by the time globalSetup executes), so a small perl HOLDER does it: it admits,
// prints ADMITTED, then keeps the flock until this process is gone (it polls its
// parent pid) or is signalled. Reservation = 1550 MB + 1250 MB per worker (costFor).
//
// Skipped when: CI / queue off (bypassedByEnv), watch mode (a long-lived dev loop
// must not squat the budget), `vitest related` (quick verify's unit subset - it must
// never wait) or a focused run (shouldQueueVitest: a few explicit test files).
//
// The holder is registered for cleanup BEFORE we await it, so a Ctrl-C during
// the wait leaves nothing behind (and a SIGKILLed vitest is covered by the
// holder noticing its parent died).
//
// THE OTHER DIRECTION. If the holder dies after admission (SIGKILL, OOM) the
// reservation is gone while this run keeps eating memory, so the budget would
// silently lie. We watch the holder and abort this vitest run (exit 1, clear
// message) unless WE killed it (teardown / process exit). Residual: if the vitest
// coordinator itself is SIGKILLed, fork workers stuck in synchronous code can
// outlive the holder (which notices its dead parent within ~0.5 s) for a moment;
// workers blocked in the event loop die with their IPC channel.

import { spawn } from 'node:child_process'
import os from 'node:os'
import {
  EXIT_QUEUE_BUSY, admitArgv, bypassedByEnv, budgetFor, costFor, findPerl, maxWaitMs, resolveQueueDir,
  resolveWorkers, shouldQueueVitest, warnNoPerl,
} from './heavy-slots.mjs'

/**
 * Wait for room and start holding it. Returns a function that gives it back,
 * or null when this run is not queued (bypass / exempt / queue unavailable).
 * @param {{
 *   env?: Record<string, string | undefined>, argv?: string[], cwd?: string,
 *   watch?: boolean, workers?: number,
 * }} [opts]
 * @returns {Promise<(() => void) | null>}
 */
export async function admitVitest(opts = {}) {
  const env = opts.env ?? process.env
  const argv = opts.argv ?? process.argv.slice(2)
  const cwd = opts.cwd ?? process.cwd()
  if (bypassedByEnv(env)) return null
  if (opts.watch) return null
  if (!shouldQueueVitest(argv, cwd)) return null
  const perl = findPerl(env)
  if (!perl) { warnNoPerl(); return null }
  const dir = resolveQueueDir(env, cwd)
  if (!dir) return null

  const workers = opts.workers ?? resolveWorkers(undefined, os.availableParallelism(), env)
  const child = spawn(perl, admitArgv({
    mode: 'hold', dir, kind: 'vitest', label: 'vitest', cost: costFor('vitest', workers),
    budget: budgetFor(env), maxWaitMs: maxWaitMs(env), parentPid: process.pid, rest: [],
  }), { stdio: ['ignore', 'pipe', 'inherit'], cwd, env })

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    process.off('exit', stop)
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }
  process.on('exit', stop)

  const code = await new Promise((resolve) => {
    let seen = ''
    child.stdout.on('data', (d) => {
      seen += d
      if (seen.includes('ADMITTED')) resolve('admitted')
      else if (seen.includes('UNQUEUED')) resolve('unqueued')
    })
    child.on('exit', (c) => resolve(c))
    child.on('error', () => resolve('error'))
  })
  if (code === 'admitted') {
    child.stdout.resume()
    child.once('exit', () => {
      if (stopped) return
      process.stderr.write('[heavy-check queue] reservation holder died - aborting this vitest run so the machine budget stays honest\n')
      process.exit(1)
    })
    // Workers and anything the tests spawn run UNDER this reservation.
    env.EW_HEAVY_HELD = '1'
    return stop
  }
  stop()
  if (code === 'unqueued') return null // the holder already said why on stderr
  if (code === EXIT_QUEUE_BUSY) process.exit(EXIT_QUEUE_BUSY) // the holder already printed "queue busy"
  // The holder died without admitting (or could not start): never block the run.
  process.stderr.write(`[heavy-check] queue holder exited (${code}); running vitest unqueued\n`)
  return null
}

/** @param {{ vitest?: { config?: { watch?: boolean, maxWorkers?: unknown } } }} [project] */
export default async function setup(project) {
  const cfg = project?.vitest?.config
  const stop = await admitVitest({
    watch: Boolean(cfg?.watch),
    workers: resolveWorkers(cfg?.maxWorkers, os.availableParallelism(), process.env),
  })
  return stop ?? undefined
}
