// Short-job priority (cache follow-ups, Item 3), the queue half: priority tickets and the bounded deferral in
// scripts/lib/sql-arms-slots.mjs. Two (or three) FAKE PROCESSES share one temp lock dir and the real pipeline lock library: each has its
// own pid / isAlive / sleep through `lockOpts`, so the test drives their polling by hand and no real time passes.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as locks from '../pipeline/lib/locks.mjs'
import { DEFER_MAX_MS, SlotTimeoutError, TICKET_MAX_AGE_MS, createTicket, deferToTickets, liveTickets, withSqlArmsSlot } from '../lib/sql-arms-slots.mjs'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-prio-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const HOST = 'test-host'
const ticketDir = () => path.join(dir, 'sqlarms-priority')
const ticketFiles = () => (fs.existsSync(ticketDir()) ? fs.readdirSync(ticketDir()).sort() : [])
const alive = (pids: number[]) => (pid: number) => pids.includes(pid)
/** one fake process's view of the lock dir */
const proc = (pid: number, extra: Record<string, unknown> = {}) => ({ dir, pid, host: HOST, isAlive: () => true, ...extra })
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

/** A fake clock and a sleep that parks until the test ticks it: the polling of each fake process is stepped by hand. */
function ticker() {
  let t = 0
  const parked: { ms: number; wake: () => void }[] = []
  return {
    now: () => t,
    sleep: (ms: number) => new Promise<void>((wake) => { parked.push({ ms, wake }) }),
    parked: () => parked.length,
    /** advance fake time by `ms` and wake everything that is parked (in the order it parked) */
    async tick(ms = 2000) {
      t += ms
      for (const p of parked.splice(0)) { p.wake(); await flush() }
    },
    set: (v: number) => { t = v },
  }
}

describe('priority tickets', () => {
  it('writes <host>-<pid>.json with pid, host, spec and createdAt, and remove() deletes it (idempotent)', () => {
    const tk = createTicket({ spec: 'a.mjs', lockOpts: proc(4242, { now: Date.parse('2026-10-19T10:00:00Z') }), env: {} })
    expect(ticketFiles()).toEqual([`${HOST}-4242.json`])
    expect(JSON.parse(fs.readFileSync(path.join(ticketDir(), `${HOST}-4242.json`), 'utf8'))).toEqual({ pid: 4242, host: HOST, spec: 'a.mjs', createdAt: '2026-10-19T10:00:00.000Z' })
    tk.remove()
    tk.remove()
    expect(ticketFiles()).toEqual([])
  })

  it('live = same host + pid alive + younger than 30 min; dead, old and garbage tickets are ignored AND swept; other hosts are ignored', () => {
    const now = Date.parse('2026-10-19T10:00:00Z')
    const at = (msAgo: number) => now - msAgo
    createTicket({ spec: 'live.mjs', lockOpts: proc(1, { now: at(1000) }), env: {} })
    createTicket({ spec: 'dead.mjs', lockOpts: proc(2, { now: at(1000) }), env: {} })
    createTicket({ spec: 'old.mjs', lockOpts: proc(3, { now: at(TICKET_MAX_AGE_MS + 1) }), env: {} })
    createTicket({ spec: 'elsewhere.mjs', lockOpts: proc(4, { now: at(1000), host: 'other-host' }), env: {} })
    fs.writeFileSync(path.join(ticketDir(), 'garbage.json'), '{ not json')
    const live = liveTickets({ lockOpts: { dir, host: HOST, now, isAlive: alive([1, 3, 4]) }, env: {} })
    expect(live.map((t) => t.pid)).toEqual([1])
    // swept: dead (pid 2), too old (3) and garbage; kept: the live one and the other host's (cannot be judged here)
    expect(ticketFiles()).toEqual(['other-host-4.json', `${HOST}-1.json`])
  })

  it('a holder of its own ticket never defers; everyone else defers to the oldest live ticket', () => {
    createTicket({ spec: 'a.mjs', lockOpts: proc(10, { now: 1_000_000 }), env: {} })
    createTicket({ spec: 'b.mjs', lockOpts: proc(20, { now: 2_000_000 }), env: {} })
    const o = (pid: number) => ({ lockOpts: proc(pid, { now: 2_500_000 }), env: {} })
    expect(deferToTickets(o(10))()).toBeNull()
    expect(deferToTickets(o(20))()).toBeNull()
    expect(deferToTickets(o(30))()).toEqual({ pid: 10 })
  })

  it('with CI set there is no ticket I/O at all: no file written, nothing read, no directory created', () => {
    const env = { CI: 'true' }
    const tk = createTicket({ spec: 'a.mjs', lockOpts: proc(1), env })
    tk.remove()
    expect(fs.existsSync(ticketDir())).toBe(false)
    // even a live-looking ticket planted by hand is not consulted (and not swept)
    fs.mkdirSync(ticketDir(), { recursive: true })
    const planted = path.join(ticketDir(), `${HOST}-9.json`)
    fs.writeFileSync(planted, JSON.stringify({ pid: 9, host: HOST, spec: 'x.mjs', createdAt: new Date().toISOString() }))
    expect(liveTickets({ lockOpts: proc(1), env })).toEqual([])
    expect(deferToTickets({ lockOpts: proc(2), env })()).toBeNull()
    expect(fs.existsSync(planted)).toBe(true)
  })
})

describe('withSqlArmsSlot: priority', () => {
  const run = (pid: number, clock: ReturnType<typeof ticker>, extra: Record<string, unknown> = {}, onSlot?: (name: string) => void) => {
    const logs: string[] = []
    const p = withSqlArmsSlot(async (name: string) => { onSlot?.(name); return name }, {
      locks, slots: 1, waitMs: 45 * 60_000, pollMs: 2000, log: (m: string) => logs.push(m), sleep: clock.sleep, now: clock.now,
      env: {}, lockOpts: proc(pid), ...extra,
    })
    return { p, logs }
  }

  it('the ticket holder wins a freed slot over an EARLIER non-ticket waiter (budget 1)', async () => {
    const clock = ticker()
    const holder = locks.tryAcquire('sqlarms-all-1', proc(1001)) // a long run holds the only slot
    expect(holder.acquired).toBe(true)
    const order: string[] = []
    const early = run(2002, clock, {}, () => order.push('early')) // waits first, has no ticket
    await flush()
    const ticket = createTicket({ spec: 'short.mjs', lockOpts: proc(3003), env: {} })
    const short = run(3003, clock, {}, () => { order.push('short'); ticket.remove() }) // a run drops its ticket once it holds a slot
    await flush()
    await clock.tick()
    expect(order).toEqual([]) // nothing moves while the slot is held
    expect(early.logs.join('\n')).toContain('sql-arms: deferring to priority ticket pid 3003')
    locks.release((holder as any).lock) // the slot frees; the early waiter polls FIRST
    await clock.tick()
    await clock.tick()
    expect(order[0]).toBe('short')
    await Promise.all([short.p])
    await clock.tick()
    await early.p
    expect(order).toEqual(['short', 'early'])
  })

  it('bounded deferral: under a steady ticket trickle a non-ticket waiter competes after 10 min of deferral, and deferral never causes its timeout', async () => {
    const clock = ticker()
    const holder = locks.tryAcquire('sqlarms-all-1', proc(1001))
    expect(holder.acquired).toBe(true)
    // a ticket that never goes away (a trickle of short runs, one after another)
    createTicket({ spec: 'short.mjs', lockOpts: proc(3003), env: {} })
    let passes = 0 // the waiter's own tryAcquire passes (the holder above went through the real library directly)
    const counting = { ...locks, tryAcquire: (...a: Parameters<typeof locks.tryAcquire>) => { passes++; return locks.tryAcquire(...a) } }
    const w = run(2002, clock, { waitMs: 5 * 60_000, locks: counting })
    let settled: unknown = 'pending'
    w.p.then((v) => { settled = v }, (e) => { settled = e })
    await flush()
    for (let i = 0; i < 9 * 30; i++) await clock.tick(2000) // 9 min: still deferring
    expect(clock.now()).toBe(9 * 60_000)
    expect(passes, 'no acquire pass while deferring').toBe(0)
    for (let i = 0; i < 5 * 30; i++) await clock.tick(2000) // to 14 min: 10 deferred, then 4 of normal waiting (< waitMs of 5)
    expect(passes, 'competes after the bound').toBeGreaterThan(0)
    expect(settled, 'deferred time does not count toward waitMs: no timeout yet').toBe('pending')
    // the slot frees: the waiter takes it although the ticket is still live
    locks.release((holder as any).lock)
    await clock.tick()
    expect(await w.p).toBe('sqlarms-all-1')
    expect(DEFER_MAX_MS).toBe(10 * 60_000)
    expect(w.logs.filter((l) => l.includes('deferring to priority ticket pid 3003')).length).toBeGreaterThan(0)
  })

  it('deferral does not count toward waitMs, yet real waiting still times out afterwards with the holders named (owners never empty)', async () => {
    const clock = ticker()
    const holder = locks.tryAcquire('sqlarms-all-1', proc(1001))
    expect(holder.acquired).toBe(true)
    createTicket({ spec: 'short.mjs', lockOpts: proc(3003), env: {} })
    const w = run(2002, clock, { waitMs: 5 * 60_000 })
    let outcome: any = 'pending'
    w.p.then(() => { outcome = 'ran' }, (e) => { outcome = e })
    await flush()
    for (let i = 0; i < 5 * 60 + 10 * 30; i++) {
      await clock.tick(2000)
      if (outcome !== 'pending') break
    }
    expect(outcome).toBeInstanceOf(SlotTimeoutError)
    // 10 min deferred + 5 min waited: the timeout came after 15 min of fake time, not at 5
    expect(clock.now()).toBeGreaterThanOrEqual(15 * 60_000)
    expect(clock.now()).toBeLessThan(15 * 60_000 + 10_000)
    expect(outcome.owners.length).toBe(1)
    expect(outcome.message).toContain('pid 1001')
  })

  it('a re-queue passes defer: null and is not deferred even though a ticket is live', async () => {
    const clock = ticker()
    createTicket({ spec: 'short.mjs', lockOpts: proc(3003), env: {} })
    const w = run(2002, clock, { defer: null })
    expect(await w.p).toBe('sqlarms-all-1') // got the free slot at once, no deferring
    expect(w.logs).toEqual([])
  })

  it('a dead ticket does not block a waiter (swept, the slot is taken on the first pass)', async () => {
    const clock = ticker()
    createTicket({ spec: 'short.mjs', lockOpts: proc(3003), env: {} })
    const w = run(2002, clock, { lockOpts: proc(2002, { isAlive: (pid: number) => pid !== 3003 }) })
    expect(await w.p).toBe('sqlarms-all-1')
    expect(ticketFiles()).toEqual([])
  })

  it('with CI set the waiter never consults tickets (a live one is ignored) and creates nothing', async () => {
    const clock = ticker()
    createTicket({ spec: 'short.mjs', lockOpts: proc(3003), env: {} })
    const w = run(2002, clock, { env: { CI: '1' } })
    expect(await w.p).toBe('sqlarms-all-1')
    expect(w.logs).toEqual([])
    expect(ticketFiles()).toEqual([`${HOST}-3003.json`])
  })
})
