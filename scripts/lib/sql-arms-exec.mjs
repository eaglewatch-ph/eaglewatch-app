// Async subprocesses for verify-sql-arms, so a signal can interrupt a call that
// is still running.
//
// WHY. The runner used to shell out to docker/psql with execFileSync. A
// synchronous call blocks the event loop, so a SIGTERM that lands mid-psql (a
// slow arm, a pg_sleep, the ~60s readiness wait) cannot run its handler until
// that call returns — and since every call was synchronous, the handler never
// got a turn at all: the run finished every remaining arm, removed its
// container from `finally` and exited 0. An interrupted run reported itself as
// a clean one, and a SIGTERM sent because the run was hung did nothing.
//
// Every docker/psql call now goes through `createExec().run`, which keeps the
// event loop free. `installInterruptHandlers` then, on SIGINT/SIGTERM/SIGHUP:
//   1. kills every in-flight child (SIGKILL — a docker CLI client being torn
//      down is not something to negotiate with; the container it talks to is
//      removed next anyway),
//   2. awaits `cleanup` (the runner removes its container unless --keep),
//   3. exits 130.
// An interrupted call NEVER settles, and nothing new starts after the signal:
// otherwise the runner would carry on to its next arm while the cleanup runs
// and print a ✗ for an arm that was cancelled, not failed.

import { spawn as nodeSpawn } from 'node:child_process'
import process from 'node:process'

export const INTERRUPT_EXIT_CODE = 130

/** Cap on ONE psql session in the throwaway container (see runPsql in scripts/verify-sql-arms.mjs). */
export const DEFAULT_SESSION_TIMEOUT_MS = 60_000
const MAX_SESSION_TIMEOUT_MS = 3_600_000

/** Ceiling for a spec's own `sessionTimeoutMs`: a hung arm must still die in bounded time. */
export const MAX_SPEC_SESSION_TIMEOUT_MS = 600_000

/**
 * The per-session timeout, in precedence order:
 *   1. `SQLARMS_SESSION_TIMEOUT_MS` (set and non-empty) wins. It exists ONLY so a test can drive the timeout path in
 *      milliseconds (scripts/__tests__/sql-arms-session-timeout.test.ts). A set-but-invalid value throws (a typo must not
 *      silently mean "default").
 *   2. `spec.sessionTimeoutMs`, for a spec whose single session is a genuinely heavy capture. It may only RAISE the cap:
 *      a safe integer from the 60s default up to MAX_SPEC_SESSION_TIMEOUT_MS (10 min); anything else throws.
 *   3. DEFAULT_SESSION_TIMEOUT_MS (60s).
 * @param {Record<string, string | undefined>} [env]
 * @param {number} [specMs]  spec.sessionTimeoutMs
 */
export function sessionTimeoutMs(env = process.env, specMs) {
  const raw = env.SQLARMS_SESSION_TIMEOUT_MS
  if ((raw === undefined || raw === '') && specMs !== undefined) {
    if (!Number.isSafeInteger(specMs) || specMs < DEFAULT_SESSION_TIMEOUT_MS || specMs > MAX_SPEC_SESSION_TIMEOUT_MS) {
      throw new RangeError(`spec.sessionTimeoutMs must be an integer from ${DEFAULT_SESSION_TIMEOUT_MS} to ${MAX_SPEC_SESSION_TIMEOUT_MS} (got ${typeof specMs === 'string' ? JSON.stringify(specMs) : String(specMs)})`)
    }
    return specMs
  }
  if (raw === undefined || raw === '') return DEFAULT_SESSION_TIMEOUT_MS
  const n = Number(raw)
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < 1 || n > MAX_SESSION_TIMEOUT_MS) {
    throw new RangeError(`SQLARMS_SESSION_TIMEOUT_MS must be an integer from 1 to ${MAX_SESSION_TIMEOUT_MS} (got "${raw}")`)
  }
  return n
}
export const INTERRUPT_SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])

/** @typedef {{ code: number, stdout: string, stderr: string, timedOut: boolean }} RunResult */
/**
 * `onSpawn(child)` runs synchronously inside run(), once the child exists. `onClose(child)` runs when the child has CLOSED (exit and
 * stdio closed, or it failed to spawn), including after an interrupt, when the awaited run() promise never settles: that is the
 * only signal a caller can trust to release something it held for the child (the parallel scheduler's slot lease).
 * @typedef {{ input?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv, cwd?: string, onSpawn?: (child: any) => void, onClose?: (child: any) => void }} RunOpts
 */
/**
 * @typedef {{
 *   run: (cmd: string, args: string[], opts?: RunOpts) => Promise<RunResult>,
 *   interrupt: () => number,
 *   inFlightPids: () => number[],
 *   settled: () => Promise<void>,
 * }} Exec
 */

/**
 * @param {{ spawn?: typeof nodeSpawn, killSignal?: NodeJS.Signals }} [deps]
 *   `killSignal` is what `interrupt()` sends: SIGKILL for docker/psql clients,
 *   SIGTERM for a child that must clean up after itself (a spec under --all).
 *   `spawn` is injectable for tests.
 * @returns {Exec}
 */
export function createExec({ spawn = nodeSpawn, killSignal = 'SIGKILL' } = {}) {
  /** @type {Set<import('node:child_process').ChildProcess>} */
  const inFlight = new Set()
  /** @type {Array<() => void>} */
  let waiters = []
  let interrupted = false

  /** @type {Exec['run']} */
  function run(cmd, args, { input, timeoutMs, env, cwd, onSpawn, onClose } = {}) {
    if (interrupted) return new Promise(() => {})
    return new Promise((resolve) => {
      const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) })
      inFlight.add(p)
      if (onSpawn) onSpawn(p)
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let done = false
      /** @param {number} code */
      const finish = (code) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        inFlight.delete(p)
        if (inFlight.size === 0) { for (const w of waiters) w(); waiters = [] }
        if (onClose) { try { onClose(p) } catch { /* a callback must not stop the result being delivered */ } }
        if (interrupted) return // never settles — see the header
        resolve({ code, stdout, stderr, timedOut })
      }
      const timer = timeoutMs
        ? setTimeout(() => { timedOut = true; p.kill('SIGKILL') }, timeoutMs)
        : null
      p.stdout?.on('data', (d) => { stdout += d })
      p.stderr?.on('data', (d) => { stderr += d })
      p.on('error', (e) => { stderr += `\nspawn failed: ${e.message}\n`; finish(127) })
      // A child killed by a signal has a null code: report it as a failure.
      p.on('close', (code) => finish(code ?? 1))
      p.stdin?.on('error', () => {}) // EPIPE if the child dies early; 'close' reports the outcome
      p.stdin?.end(input ?? '')
    })
  }

  return {
    run,
    interrupt() {
      interrupted = true
      const n = inFlight.size
      for (const p of inFlight) {
        try { p.kill(killSignal) } catch { /* already gone */ }
      }
      return n
    },
    inFlightPids: () => [...inFlight].map((p) => p.pid).filter((pid) => typeof pid === 'number'),
    /** Resolves once no child is running (at once if none is). */
    settled: () => (inFlight.size === 0 ? Promise.resolve() : new Promise((r) => { waiters.push(() => r(undefined)) })),
  }
}

/**
 * Wire SIGINT/SIGTERM/SIGHUP to: kill in-flight calls → await cleanup → exit 130.
 * A second signal while the cleanup runs is ignored (the cleanup runs once).
 * @param {{ exec: Exec, cleanup: () => unknown, exit?: (code: number) => void }} opts
 */
export function installInterruptHandlers({ exec, cleanup, exit = (code) => process.exit(code) }) {
  let handling = false
  const onSignal = async () => {
    if (handling) return
    handling = true
    exec.interrupt()
    try {
      await cleanup()
    } catch (e) {
      console.error(`verify-sql-arms: cleanup after interrupt failed: ${e instanceof Error ? e.message : e}`)
    }
    exit(INTERRUPT_EXIT_CODE)
  }
  for (const sig of INTERRUPT_SIGNALS) process.on(sig, onSignal)
}
