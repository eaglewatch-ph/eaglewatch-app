// scripts/lib/verify-signals.mjs
//
// Signal forwarding for `node scripts/verify.mjs`. Every verify step runs through
// `runShellAsync` (scripts/pipeline/lib/proc.mjs), which spawns it `detached: true`
// so a step timeout can kill the whole tree. The side effect: the step's `sh -c`
// leads its OWN process group, so a SIGTERM / SIGINT / SIGHUP sent to verify is
// not seen by it, and Node's default handler exits verify at once. The running step
// (say `node scripts/run-heavy.mjs tsc` -> perl admit -> tsc) is orphaned (ppid 1)
// and keeps running, holding its heavy-check queue reservation (scripts/lib/
// heavy-slots.mjs) and several GB of memory until it finishes on its own.
//
// FIX. On the first signal, forward the SAME signal to every direct child of
// verify that leads its own group (`process.kill(-pid, sig)`), wait for those
// groups to be gone (the steps get `graceMs` to clean up), SIGKILL whatever is
// left, then exit 128 + signal number like an unhandled signal would. A second
// signal while waiting skips the grace and SIGKILLs at once. A step that finishes
// during the wait lets verify start the next one, so the child list is re-read on
// every poll and late groups are signalled too.
//
// Only detached group leaders are forwarded to: children that share verify's own
// group get a terminal Ctrl-C directly, and signalling them twice helps nobody.
//
// POSIX only (`ps`, negative pids); on win32 the installer is a no-op. Used by
// scripts/verify.mjs's CLI entry point only, never by the in-process runVerify
// the tests call. Node builtins only.

import os from 'node:os'
import { execFileSync } from 'node:child_process'

export const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
const POLL_MS = 100

/**
 * Pids of the direct children of `parentPid` that lead their own process group
 * (pid === pgid), from `ps -A -o pid=,ppid=,pgid=` output. Blank and malformed
 * lines are skipped.
 * @param {string} psText
 * @param {number} parentPid
 * @returns {number[]}
 */
export function childGroupLeaders(psText, parentPid) {
  const leaders = []
  for (const line of String(psText).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (!m) continue
    const [pid, ppid, pgid] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (ppid === parentPid && pid === pgid) leaders.push(pid)
  }
  return leaders
}

/** Live listing of this process's group-leading children; [] when `ps` is unavailable. */
function psChildGroups() {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' })
    return childGroupLeaders(out, process.pid)
  } catch {
    return []
  }
}

function groupAlive(kill, pid) {
  try {
    kill(-pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM' // exists, just not ours to signal
  }
}

function signalGroup(kill, pid, sig) {
  try { kill(-pid, sig) } catch { /* ESRCH: already gone */ }
}

/**
 * Install SIGINT / SIGTERM / SIGHUP handlers that forward the signal to the
 * detached step groups before exiting. Returns an uninstall function.
 * Dependencies are injectable for tests.
 * @param {object} [opts]
 * @param {number} [opts.graceMs] how long the groups get to exit before SIGKILL
 * @param {() => number[]} [opts.listChildGroups] leaders of verify's detached children
 * @param {(pid: number, sig: string | number) => void} [opts.kill] process.kill semantics (throws ESRCH)
 * @param {(code: number) => void} [opts.exit]
 * @param {NodeJS.EventEmitter} [opts.target] where the handlers are attached
 * @param {string} [opts.platform]
 * @returns {() => void}
 */
export function installSignalForwarding({
  graceMs = 10_000,
  listChildGroups = psChildGroups,
  kill = (pid, sig) => process.kill(pid, sig),
  exit = (code) => process.exit(code),
  target = process,
  platform = process.platform,
} = {}) {
  if (platform === 'win32') return () => {}

  let stopping = false
  let finished = false
  const known = new Set() // every group signalled so far
  const forward = (sig) => {
    for (const pid of listChildGroups()) {
      if (known.has(pid)) continue
      known.add(pid)
      signalGroup(kill, pid, sig)
    }
  }
  const finish = (code) => {
    finished = true
    exit(code)
  }
  const killAll = (code) => {
    for (const pid of known) signalGroup(kill, pid, 'SIGKILL')
    finish(code)
  }

  const handlers = FORWARDED_SIGNALS.map((sig) => {
    const code = 128 + (os.constants.signals[sig] ?? 0)
    const handler = () => {
      if (stopping) { // second signal: no more grace
        forward(sig)
        killAll(code)
        return
      }
      stopping = true
      forward(sig)
      const deadline = Date.now() + graceMs
      const poll = () => {
        if (finished) return
        forward(sig) // a step that just exited may have let verify start the next one
        if (![...known].some((pid) => groupAlive(kill, pid))) return finish(code)
        if (Date.now() >= deadline) return killAll(code)
        setTimeout(poll, POLL_MS)
      }
      poll()
    }
    target.on(sig, handler)
    return [sig, handler]
  })
  return () => { for (const [sig, handler] of handlers) target.off(sig, handler) }
}
