// A machine-wide queue for `verify-sql-arms.mjs --all`: at most N runs at once, the rest wait their turn.
//
// WHY. Every worktree's full verify runs `--all` (~46 specs, a throwaway Postgres container each, one after
// another). On 2026-10-12 seven to nine Claude sessions ran it at the same time on the shared Mac; each run slowed
// to a crawl and two full verifies hit verify's 30-minute step cap with ZERO failing arms — pure contention. Waiting
// for a free slot costs less than everyone running at a fraction of the speed.
//
// HOW. N named machine-wide locks (`sqlarms-all-1` … `sqlarms-all-N`) from the pipeline's lock library
// (scripts/pipeline/lib/locks.mjs, the same one verify uses for the shared database). A run takes the first free
// slot. A slot held by a dead PID on this machine is reclaimed by the lock library itself, so a killed run never
// blocks the queue. On CI there is one run per runner, so the first slot is always free.
//
// Waiting too long is a FAILURE with the slot holders named — never a silent pass and never "run anyway", which
// would just bring the contention back.
//
// PRIORITY TICKETS (short-job priority, spec 2026-10-19 Item 3). A cached run that has exactly one short spec to run writes a ticket
// `<lockDir>/sqlarms-priority/<host>-<pid>.json` before it queues. A waiter WITHOUT a ticket then skips its tryAcquire pass while a
// live ticket exists, so a slot that frees goes to the ticket holder instead of an earlier long waiter. It is best-effort and BOUNDED:
// a waiter defers for at most DEFER_MAX_MS in total (that time does not count toward waitMs), then competes normally. A ticket is
// live = same host, pid alive, younger than TICKET_MAX_AGE_MS; others are ignored and swept. On CI there is no ticket I/O at all.
//
// Knobs: SQLARMS_SLOTS (1–8, default 2), SQLARMS_SLOT_WAIT_MIN (1–240, default 45).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultLockDir, isPidAlive } from '../pipeline/lib/locks.mjs'

export const DEFAULT_SLOTS = 2
/** A waiter without a ticket defers to live tickets for at most this long in total, then competes normally. */
export const DEFER_MAX_MS = 10 * 60_000
/** A ticket older than this is ignored and swept (a run that has not got a slot in 30 minutes lost its claim). */
export const TICKET_MAX_AGE_MS = 30 * 60_000
const TICKET_DIR = 'sqlarms-priority'
export const DEFAULT_PARALLEL = 2
export const DEFAULT_WAIT_MIN = 45
const MAX_SLOTS = 8
const MAX_PARALLEL = 3
const MAX_WAIT_MIN = 240
const NOTE_EVERY_MS = 30_000

export class SlotTimeoutError extends Error {
  constructor(waitedMs, owners) {
    const who = owners.map((o) => (o ? `pid ${o.pid ?? '?'} on ${o.host ?? '?'} since ${o.startedAt ?? '?'}` : 'unknown')).join('; ')
    super(`gave up waiting for a sql-arms slot after ${Math.round(waitedMs / 60_000)} min — all ${owners.length} busy (${who})`)
    this.name = 'SlotTimeoutError'
    this.owners = owners
  }
}

function intInRange(raw, name, min, max, fallback) {
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new RangeError(`${name} must be a whole number ${min}–${max}, got ${JSON.stringify(raw)}`)
  return Number(raw)
}

// { slots, waitMs } from the environment; throws RangeError on a bad value (a typo must not silently mean "default").
/** @param {Record<string, string | undefined>} [env] */
export function slotConfig(env = process.env) {
  const slots = intInRange(env.SQLARMS_SLOTS, 'SQLARMS_SLOTS', 1, MAX_SLOTS, DEFAULT_SLOTS)
  const waitMin = intInRange(env.SQLARMS_SLOT_WAIT_MIN, 'SQLARMS_SLOT_WAIT_MIN', 1, MAX_WAIT_MIN, DEFAULT_WAIT_MIN)
  return { slots, waitMs: waitMin * 60_000 }
}

/**
 * SQLARMS_PARALLEL: how many specs ONE cached run may have in flight (1–3, default 2). The extra ones each hold their own slot, so
 * the machine-wide budget (SQLARMS_SLOTS) is unchanged. Throws RangeError on a bad value, like slotConfig.
 * @param {Record<string, string | undefined>} [env]
 */
export function parallelConfig(env = process.env) {
  return intInRange(env.SQLARMS_PARALLEL, 'SQLARMS_PARALLEL', 1, MAX_PARALLEL, DEFAULT_PARALLEL)
}

const inCi = (env) => env.CI !== undefined && env.CI !== ''
const safeHost = (host) => String(host).replace(/[^A-Za-z0-9._-]/g, '_')

/** @typedef {{ dir?: string, now?: number, host?: string, pid?: number, isAlive?: (pid: number) => boolean }} TicketOpts */

const ticketDirOf = (lockOpts) => path.join(lockOpts.dir ?? defaultLockDir(), TICKET_DIR)

function writeTicketFile(dir, file, text) {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

function readTicketFiles(dir) {
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = path.join(dir, name)
    let data = null
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* unreadable: handled by the caller as garbage */ }
    out.push({ file, data })
  }
  return out
}

function unlinkTicket(file) {
  try { fs.unlinkSync(file) } catch { /* already gone */ }
}

/**
 * The live priority tickets on this machine, oldest first; dead (same host, pid gone), too old and garbage ones are swept.
 * With CI set: [] and no I/O. Never throws.
 * @param {{ lockOpts?: TicketOpts, env?: Record<string, string | undefined> }} [o]
 * @returns {{ pid: number, host: string, spec: string, createdAt: string }[]}
 */
export function liveTickets({ lockOpts = {}, env = process.env } = {}) {
  if (inCi(env)) return []
  const now = lockOpts.now ?? Date.now()
  const host = lockOpts.host ?? os.hostname()
  const isAlive = lockOpts.isAlive ?? isPidAlive
  const live = []
  try {
    for (const { file, data } of readTicketFiles(ticketDirOf(lockOpts))) {
      const at = typeof data?.createdAt === 'string' ? Date.parse(data.createdAt) : NaN
      if (!Number.isInteger(data?.pid) || typeof data?.host !== 'string' || !Number.isFinite(at)) { unlinkTicket(file); continue }
      if (now - at >= TICKET_MAX_AGE_MS) { unlinkTicket(file); continue }
      if (data.host !== host) continue // another machine's pid cannot be checked here: neither trusted nor swept
      if (!isAlive(data.pid)) { unlinkTicket(file); continue }
      live.push({ pid: data.pid, host: data.host, spec: String(data.spec ?? ''), createdAt: data.createdAt })
    }
  } catch { /* priority is best-effort: a broken ticket directory means "no ticket" */ }
  return live.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.pid - b.pid)
}

/**
 * Write this process's ticket. Returns { remove() } (idempotent, never throws); with CI set a no-op handle and no I/O.
 * @param {{ spec: string, lockOpts?: TicketOpts, env?: Record<string, string | undefined> }} o
 */
export function createTicket({ spec, lockOpts = {}, env = process.env }) {
  if (inCi(env)) return { remove() {} }
  const pid = lockOpts.pid ?? process.pid
  const host = lockOpts.host ?? os.hostname()
  const file = path.join(ticketDirOf(lockOpts), `${safeHost(host)}-${pid}.json`)
  try {
    writeTicketFile(ticketDirOf(lockOpts), file, JSON.stringify({ pid, host, spec, createdAt: new Date(lockOpts.now ?? Date.now()).toISOString() }))
  } catch { /* no ticket: the run just queues without priority */ }
  let removed = false
  return {
    remove() {
      if (removed) return
      removed = true
      unlinkTicket(file)
    },
  }
}

/**
 * The default `defer` of withSqlArmsSlot: { pid } of a live ticket held by someone else, or null. A process holding its own ticket
 * never defers (ticket holders contend normally); with CI set always null and no I/O.
 * @param {{ lockOpts?: TicketOpts, env?: Record<string, string | undefined> }} [o]
 */
export function deferToTickets({ lockOpts = {}, env = process.env } = {}) {
  const me = lockOpts.pid ?? process.pid
  const host = lockOpts.host ?? os.hostname()
  return () => {
    const live = liveTickets({ lockOpts, env })
    if (live.some((t) => t.pid === me && t.host === host)) return null
    const first = live.find((t) => t.pid !== me)
    return first ? { pid: first.pid } : null
  }
}

/**
 * ONE non-blocking pass over sqlarms-all-1..N: a lease on the first free slot, or null (never waits). The slot this process already
 * holds counts as taken (a lock held by a live pid is held), so a lease is always a DIFFERENT slot.
 * @returns {{ name: string, lock: any } | null}
 */
export function tryTakeExtra({ locks, slots, lockOpts = {} }) {
  for (let i = 1; i <= slots; i++) {
    const name = `sqlarms-all-${i}`
    const r = locks.tryAcquire(name, lockOpts)
    if (r.acquired) return { name, lock: r.lock }
  }
  return null
}

// Takes a free slot (waiting if needed), runs fn(slotName, { releaseSlot }), releases the slot, returns fn's result.
// locks = { tryAcquire, release } (the pipeline lock library, injectable for tests); lockOpts are passed through to
// tryAcquire (tests give a temp `dir`). `releaseSlot()` (idempotent) gives the slot up before fn returns — a cached run that yields
// to a priority ticket does that; the slot is still released once in the finally if fn never did.
//
// `defer`: () => { pid } | null. Undefined = the ticket default (deferToTickets; bypassed when env.CI is set); null = never defer.
// While it answers non-null the waiter skips its tryAcquire pass (log: deferring to priority ticket pid N). Deferral is bounded
// (deferMaxMs in total) and never counted toward waitMs, so deferring cannot create a SlotTimeoutError that would not have happened.
/**
 * @param {(slotName: string, handle: { releaseSlot: () => void }) => any} fn
 * @param {{ locks: any, slots: number, waitMs: number, lockOpts?: any, pollMs?: number, log?: (m: string) => void, sleep?: (ms: number) => Promise<void>, now?: () => number, defer?: (() => { pid: number } | null) | null, env?: Record<string, string | undefined>, deferMaxMs?: number }} opts
 */
export async function withSqlArmsSlot(fn, { locks, slots, waitMs, lockOpts = {}, pollMs = 2000, log = console.error, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => performance.now(), defer, env = process.env, deferMaxMs = DEFER_MAX_MS }) {
  const started = now()
  const deferFn = defer === undefined ? (inCi(env) ? null : deferToTickets({ lockOpts, env })) : defer
  let deferredMs = 0
  let lastNote = -Infinity
  let lastDeferNote = -Infinity
  for (;;) {
    if (deferFn !== null && deferredMs < deferMaxMs) {
      const ticket = deferFn()
      if (ticket) {
        const t = now()
        if (t - lastDeferNote >= NOTE_EVERY_MS) {
          lastDeferNote = t
          log(`sql-arms: deferring to priority ticket pid ${ticket.pid}`)
        }
        await sleep(Math.min(pollMs, deferMaxMs - deferredMs))
        deferredMs += Math.max(0, now() - t)
        continue
      }
    }
    const owners = []
    for (let i = 1; i <= slots; i++) {
      const name = `sqlarms-all-${i}`
      const r = locks.tryAcquire(name, lockOpts)
      if (r.acquired) {
        const waited = now() - started
        if (waited >= 1000) log(`sql-arms: got slot ${i}/${slots} after ${Math.round(waited / 1000)}s`)
        let released = false
        const releaseSlot = () => {
          if (released) return
          released = true
          try { locks.release(r.lock) } catch { /* a lost slot must not hide fn's result or error */ }
        }
        try {
          return await fn(name, { releaseSlot })
        } finally {
          releaseSlot()
        }
      }
      owners.push(r.owner ?? null)
    }
    const waited = now() - started - deferredMs
    if (waited >= waitMs) throw new SlotTimeoutError(waited, owners)
    if (waited - lastNote >= NOTE_EVERY_MS) {
      lastNote = waited
      log(`sql-arms: all ${slots} slots busy (${owners.map((o) => `pid ${o?.pid ?? '?'}`).join(', ')}) — waiting${waited >= 1000 ? `, ${Math.round(waited / 1000)}s so far` : ''}`)
    }
    await sleep(Math.min(pollMs, Math.max(0, waitMs - waited)))
  }
}
