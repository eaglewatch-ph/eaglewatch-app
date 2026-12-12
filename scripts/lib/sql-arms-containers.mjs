// Ownership labels for verify-sql-arms' throwaway Postgres containers, and the
// rule for which leftovers a run may sweep.
//
// WHY. The runner removes its container on success, on a failed arm and on
// Ctrl-C/kill — but nothing runs on SIGKILL (an agent sandbox timeout, a closed
// laptop lid mid-`--all`), and on 2026-10-05 27 `sqlarms-*` containers were
// found idling on one Mac, the oldest 4h old. Deleting by name prefix, age or a
// dead PID is NOT safe on its own: a `--keep` container outlives its node
// process on purpose (someone is in it with `docker exec … psql`), and other
// sessions' runs are live at the same time. So every container carries its
// owner's PID, host and keep flag, and a run sweeps ONLY a container that is
//   labelled (unlabelled legacy ones are reported, never touched),
//   from this host (a shared Docker daemon must not judge another host's PIDs),
//   not kept on purpose,
//   and whose owner PID is dead.
//
// "Dead" means not RUNNING: a killed process its parent has not reaped yet is a ZOMBIE and still answers signal 0, so
// isProcessRunning below also asks `ps` for its state. On Ubuntu `/bin/sh` is dash, which does not exec the last command of
// `sh -c`: a runner started through `spawn(cmd, { shell: true })` is a grandchild under `sh`, and after a group SIGKILL it sits
// as a zombie until init reaps it, so the attempt ledger read a killed run as still running (flaky test #1560).

import { spawnSync } from 'node:child_process'
import { isPidAlive } from '../pipeline/lib/locks.mjs'

/** @typedef {{ name: string, pid: string, host: string, keep: string }} PsRow */
/** @typedef {{ remove: PsRow[], live: PsRow[], kept: PsRow[], legacy: PsRow[], otherHost: PsRow[] }} Classified */

export const LABEL_PID = 'sqlarms.pid'
export const LABEL_HOST = 'sqlarms.host'
export const LABEL_KEEP = 'sqlarms.keep'

/**
 * `docker run` args that stamp a container with its owner.
 * @param {{ pid: number, host: string, keep: boolean }} owner
 * @returns {string[]}
 */
export function ownerLabelArgs({ pid, host, keep }) {
  return [
    '--label', `${LABEL_PID}=${pid}`,
    '--label', `${LABEL_HOST}=${host}`,
    '--label', `${LABEL_KEEP}=${keep ? '1' : '0'}`,
  ]
}

/** `docker ps` --format that `parsePsLines` reads. */
export const PS_FORMAT =
  `{{.Names}}\t{{.Label "${LABEL_PID}"}}\t{{.Label "${LABEL_HOST}"}}\t{{.Label "${LABEL_KEEP}"}}`

/**
 * Parse `docker ps -a --format PS_FORMAT` output into rows.
 * @param {string} text
 * @returns {PsRow[]}
 */
export function parsePsLines(text) {
  const clean = (v) => (v === undefined || v === '<no value>' ? '' : v.trim())
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const [name, pid, host, keep] = l.split('\t')
      return { name: clean(name), pid: clean(pid), host: clean(host), keep: clean(keep) }
    })
}

/**
 * Sort sqlarms containers into what this run may remove and what it must leave.
 * `isAlive(pid)` is injected so the rule is testable without real processes.
 * @param {PsRow[]} rows
 * @param {{ host: string, isAlive: (pid: number) => boolean }} opts
 * @returns {Classified}
 */
export function classifyContainers(rows, { host, isAlive }) {
  /** @type {Classified} */
  const out = { remove: [], live: [], kept: [], legacy: [], otherHost: [] }
  for (const row of rows) {
    if (!row.name.startsWith('sqlarms-')) continue
    const pid = Number(row.pid)
    if (!row.pid || !Number.isInteger(pid) || pid <= 0) out.legacy.push(row)
    else if (row.host !== host) out.otherHost.push(row)
    else if (row.keep === '1') out.kept.push(row)
    else if (isAlive(pid)) out.live.push(row)
    else out.remove.push(row)
  }
  return out
}

/**
 * The process state letter from `ps` (R, S, D, T, Z, X ...), or null when it cannot be told: Windows, no `ps`, an error, a
 * non-zero exit, empty or unrecognised output. Never throws.
 * @param {number} pid
 * @returns {string | null}
 */
function psState(pid) {
  try {
    if (process.platform === 'win32') return null
    const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 })
    if (r.error || r.status !== 0) return null
    const c = String(r.stdout ?? '').trim().charAt(0)
    return /^[A-Za-z]$/.test(c) ? c : null
  } catch {
    return null
  }
}

/**
 * True while the process is really running: signal 0 gets through (EPERM = alive, owned by someone else, like isPidAlive) and
 * it is not a zombie (Z) or dead (X). An unknown state counts as running: wrongly ending a live run is worse than a late abandon.
 * @param {number} pid
 * @param {{ kill?: (pid: number, sig: 0) => unknown, procState?: (pid: number) => string | null }} [opts]
 */
export function isProcessRunning(pid, { kill, procState = psState } = {}) {
  if (!isPidAlive(pid, kill)) return false
  let state = null
  try {
    state = procState(pid)
  } catch {
    state = null
  }
  return state !== 'Z' && state !== 'X'
}

/**
 * Whether a container owner's PID is still running (see isProcessRunning).
 * @param {number} pid
 */
export function pidIsAlive(pid) {
  return isProcessRunning(pid)
}
