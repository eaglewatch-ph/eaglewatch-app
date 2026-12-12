// Short-job priority (cache follow-ups, Item 3), the scheduler half: how a RUNNING cached run (runSpecs' parallel path) gives its idle
// slot to a waiting priority ticket and queues again. In-process over a FAKE exec (children the test closes by hand) and FAKE locks (a
// Set of held slot names), like sql-arms-run-all-parallel.test.ts. The fakes check ACTIVE CHILDREN <= LOCKS HELD at every step, and the
// "other process" helper checks that the machine-wide active children never exceed the slot budget.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runSpecs } from '../lib/sql-arms-run-all.mjs'
import { createTicket } from '../lib/sql-arms-slots.mjs'

type Child = { name: string; closed: boolean; opts: any; resolve: (code: number) => void }

// settleMs: how long an interrupted run waits for its children before it gives up and releases their slots anyway (that bound is
// real behaviour, SETTLE_MS in production). The default 40 ms is short so wedged-child tests stay fast, but a test that keeps
// children alive across a polling loop must pass a bound the loop cannot outlast on a loaded machine, or the run legitimately lets go.
function world({ slots = 1, settleMs = 40 } = {}) {
  const held = new Set<string>()
  const violations: string[] = []
  const children: Child[] = []
  const active = new Set<Child>()
  const mine = new Set<string>()
  const others = new Set<string>() // slots taken by the "other process" (each runs one child there)
  const logs: string[] = []
  const waiters: (() => void)[] = []
  let interrupted = false
  let cleanup: (() => Promise<void>) | null = null

  const check = (what: string) => {
    if (active.size > mine.size) violations.push(`${what}: ${active.size} active children but only ${mine.size} locks held`)
    if (active.size + others.size > slots) violations.push(`${what}: ${active.size} + ${others.size} (other process) active children > ${slots} slots`)
  }
  const locks = {
    tryAcquire: (name: string) => {
      if (held.has(name)) return { acquired: false, owner: { pid: 9 } }
      held.add(name); mine.add(name)
      return { acquired: true, lock: { name } }
    },
    release: (l: { name: string }) => { held.delete(l.name); mine.delete(l.name); check(`release ${l.name}`) },
  }
  const exec = {
    run: (_c: string, args: string[], opts: any) => {
      if (interrupted) return new Promise(() => {})
      const name = String(args[1]).split('/').pop()!
      return new Promise((resolve) => {
        const c: Child = { name, closed: false, opts, resolve: () => {} }
        children.push(c); active.add(c)
        opts.onSpawn?.(c)
        check(`spawn ${name}`)
        c.resolve = (code: number) => {
          if (c.closed) return
          c.closed = true; active.delete(c)
          if (active.size === 0) waiters.splice(0).forEach((w) => w())
          opts.onClose?.(c)
          if (!interrupted) resolve({ code, stdout: '', stderr: '', timedOut: false })
        }
      })
    },
    interrupt: () => { interrupted = true; return active.size },
    inFlightPids: () => [...active].map((_, i) => 1000 + i),
    settled: () => (active.size === 0 ? Promise.resolve() : new Promise<void>((r) => { waiters.push(r) })),
  }
  const ticket = { live: false }
  const afterRequeue = vi.fn(async () => {})
  const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms))
  /** poll for a condition instead of napping a fixed time: a loaded machine takes longer than any nap we could pick */
  const until = async (cond: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 2))
  }
  const w = {
    held, violations, active, others, logs, locks, ticket, afterRequeue, flush, nap, until, children,
    names: () => [...active].map((c) => c.name).sort(),
    finish: async (n: string, code = 0) => { children.find((c) => c.name === n && !c.closed)!.resolve(code); await flush() },
    /** the other process polls for a free slot: takes every free one (one child each) and checks the machine-wide budget */
    otherPolls: () => {
      for (let i = 1; i <= slots; i++) {
        const name = `sqlarms-all-${i}`
        if (!held.has(name)) { held.add(name); others.add(name) }
      }
      check('other process took slots')
      return others.size
    },
    otherLeaves: () => { for (const n of others) held.delete(n); others.clear() },
    fire: async () => { exec.interrupt(); const p = cleanup!(); await flush(); return p },
    start(opts: Record<string, any> = {}) {
      return runSpecs({
        runnerEntry: '/runner.mjs',
        names: opts.names ?? [],
        slot: { slots, waitMs: opts.waitMs ?? 5000, pollMs: 1, log: (m: string) => logs.push(m) },
        locks,
        parallel: opts.parallel === null ? undefined : { max: 2, solo: () => false, retryMs: 5, yieldWaitMs: 3000,
          extra: {
            tryTake: () => { for (let i = 1; i <= slots; i++) { const l = locks.tryAcquire(`sqlarms-all-${i}`); if (l.acquired) return l.lock } return null },
            release: (l: { name: string }) => locks.release(l),
          },
          beforeExtraLease: () => !ticket.live, onWorkerIdle: () => ticket.live, afterRequeue,
          ...opts.parallel },
        internals: { createExec: (() => exec) as any, installInterruptHandlers: (({ cleanup: c }: { cleanup: () => Promise<void> }) => { cleanup = c }) as any, settleMs },
        ...Object.fromEntries(Object.entries(opts).filter(([k]) => !['names', 'parallel', 'waitMs'].includes(k))),
      })
    },
  }
  return w
}

let logSpy: ReturnType<typeof vi.spyOn>
let errSpy: ReturnType<typeof vi.spyOn>
const out = (): string[] => logSpy.mock.calls.map((c: unknown[]) => c.join(' '))
beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { logSpy.mockRestore(); errSpy.mockRestore() })

describe('a running cached run yields to a priority ticket', () => {
  it('between specs: gives up its idle slot, the ticket holder uses it, the run queues again and finishes (budget 1)', async () => {
    const w = world({ slots: 1 })
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'] })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs'])
    w.ticket.live = true // a short run queued up
    await w.finish('a.mjs') // a worker went idle: the run gives its slot up instead of starting b
    expect(w.held.size).toBe(0)
    expect(w.names()).toEqual([])
    expect(out()).toContain('sql-arms: a priority ticket is waiting — giving up this slot between specs (yield 1/3)')
    // the ticket holder gets the slot (the other process); while it holds it nothing of ours runs
    expect(w.otherPolls()).toBe(1)
    await w.nap(30)
    expect(w.names()).toEqual([])
    w.ticket.live = false
    w.otherLeaves()
    await w.nap(30)
    expect(w.afterRequeue).toHaveBeenCalledTimes(1) // keys refreshed on the re-acquire
    expect(out()).toContain('sql-arms: re-queuing for a slot (2 specs left)')
    expect(w.names()).toEqual(['b.mjs'])
    await w.finish('b.mjs')
    await w.finish('c.mjs')
    const r = await p
    expect(r.executed).toBe(3)
    expect(w.violations).toEqual([])
    expect(w.held.size).toBe(0)
  })

  it('with a busy extra lease: idle slot is released, the busy lease carries on as the base, nothing new starts, then the run re-queues', async () => {
    const w = world({ slots: 2 })
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'] })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs', 'b.mjs']) // a on the run's slot, b on a lease
    w.ticket.live = true
    await w.finish('a.mjs') // a's worker is idle: its run slot goes, b's lease stays
    expect(w.held.size).toBe(1) // exactly one slot freed for the ticket
    expect(w.names()).toEqual(['b.mjs']) // c was NOT started (no new lease while a ticket is live, no run slot left)
    expect(w.afterRequeue).not.toHaveBeenCalled()
    expect(w.otherPolls()).toBe(1) // the ticket holder takes the freed slot: still within the budget of 2
    w.ticket.live = false
    w.otherLeaves()
    // the lease becomes the base: c now starts on a lease (the ticket is gone), no re-queue was needed
    await w.nap(30)
    expect(w.names()).toEqual(['b.mjs', 'c.mjs'])
    expect(w.afterRequeue).not.toHaveBeenCalled()
    await w.finish('b.mjs')
    await w.finish('c.mjs')
    expect((await p).executed).toBe(3)
    expect(w.violations).toEqual([])
    expect(w.held.size).toBe(0)
  })

  it('zero leases left after a yield: waits for the ticket, then re-queues (here the busy lease finishes first)', async () => {
    const w = world({ slots: 2 })
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'] })
    await w.flush()
    w.ticket.live = true
    await w.finish('a.mjs')
    await w.finish('b.mjs') // the last lease is gone, c is left: zero leases => wait for the ticket, then queue again
    expect(w.held.size).toBe(0)
    expect(w.names()).toEqual([])
    w.ticket.live = false
    await w.nap(30)
    expect(w.afterRequeue).toHaveBeenCalledTimes(1)
    expect(w.names()).toEqual(['c.mjs'])
    await w.finish('c.mjs')
    expect((await p).executed).toBe(3)
    expect(w.violations).toEqual([])
  })

  it('a zero-lease re-queue is NOT deferred: with a ticket still live after the wait it takes the free slot at once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-prio-rq-'))
    try {
      const w = world({ slots: 1 })
      // env {}: the default defer of withSqlArmsSlot is active (not bypassed by a CI variable of the test runner)
      const p = w.start({ names: ['a.mjs', 'b.mjs'], lockOpts: { dir }, env: {}, parallel: { yieldWaitMs: 40 } })
      await w.flush()
      // another process's REAL ticket in the lock dir: a first-time waiter would defer to it (up to 10 min)
      createTicket({ spec: 'short.mjs', lockOpts: { dir, pid: process.ppid }, env: {} })
      w.ticket.live = true
      await w.finish('a.mjs') // yield; the ticket never clears within the 40 ms wait
      await w.nap(150)
      expect(w.names(), 'queued again without deferring').toEqual(['b.mjs'])
      expect(w.logs.filter((l) => l.includes('deferring'))).toEqual([])
      expect(w.afterRequeue).toHaveBeenCalledTimes(1)
      await w.finish('b.mjs')
      expect((await p).executed).toBe(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('yield cap: at most 3 yields per run, then it carries on whatever tickets exist', async () => {
    const w = world({ slots: 1 })
    w.ticket.live = true // a ticket is ALWAYS live
    const names = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'e.mjs', 'f.mjs']
    const p = w.start({ names, parallel: { yieldWaitMs: 10 } })
    for (let i = 0; i < 400 && w.active.size + 1 > 0; i++) {
      await w.nap(3)
      const running = w.names()
      if (running.length) await w.finish(running[0])
      if (w.children.length === names.length && w.active.size === 0) break
    }
    const r = await p
    expect(r.executed).toBe(6)
    expect(out().filter((l) => l.includes('giving up this slot between specs'))).toHaveLength(3)
    expect(w.violations).toEqual([])
  })

  it('a SlotTimeoutError on the re-queue carries the number of specs that ran', async () => {
    const w = world({ slots: 1 })
    const p = w.start({ names: ['a.mjs', 'b.mjs'], waitMs: 60 })
    p.catch(() => {})
    await w.flush()
    w.ticket.live = true
    await w.finish('a.mjs')
    w.otherPolls() // the ticket holder never leaves
    w.ticket.live = false
    const err: any = await p.then(() => null, (e) => e)
    expect(err?.name).toBe('SlotTimeoutError')
    expect(err.executed).toBe(1)
  })
})

describe('after a re-queue the run re-plans and keeps its slot until its children close', () => {
  // Park the run with nothing left running (slots 2: a on the run slot, b on a lease; both finish while a ticket is live).
  async function parkedWorld(extraParallel: Record<string, any>, locksRef?: { current: any }, settleMs?: number) {
    const w = world({ slots: 2, settleMs })
    if (locksRef) locksRef.current = w.locks
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs'], parallel: extraParallel })
    p.catch(() => {})
    await w.flush()
    w.ticket.live = true
    await w.finish('a.mjs')
    await w.finish('b.mjs')
    expect(w.held.size).toBe(0)
    expect(w.names()).toEqual([])
    return { w, p }
  }

  it('R1-B1: a spec that became solo while the run was parked never overlaps another child after the re-acquire', async () => {
    const solo = new Set<string>()
    const { w, p } = await parkedWorld({
      solo: (n: string) => solo.has(n),
      afterRequeue: async () => { solo.add('c.mjs') }, // the refreshed keys now call c timing-sensitive
    })
    w.ticket.live = false
    await w.until(() => w.names().length > 0) // the run re-queues and re-acquires
    // d is the only non-solo spec left: it runs first, alone on the run slot (a lease is free, but c must not take it)
    expect(w.names()).toEqual(['d.mjs'])
    await w.finish('d.mjs')
    await w.nap(10)
    expect(w.names()).toEqual(['c.mjs']) // c alone
    await w.nap(30)
    expect(w.names()).toEqual(['c.mjs'])
    await w.finish('c.mjs')
    expect((await p).executed).toBe(4)
    expect(w.violations).toEqual([])
  })

  it('R1-B2: a scheduler error after the re-acquire keeps the slot until the running child has closed', async () => {
    let requeued = false
    const realTake = (): any => { for (let i = 1; i <= 2; i++) { const l = locksRef.current!.tryAcquire(`sqlarms-all-${i}`); if (l.acquired) return l.lock } return null }
    const locksRef: { current: any } = { current: null }
    const { w, p } = await parkedWorld({
      afterRequeue: async () => { requeued = true },
      extra: {
        tryTake: () => { if (requeued) throw new Error('boom: lease lookup failed'); return realTake() },
        release: (l: { name: string }) => locksRef.current!.release(l),
      },
    }, locksRef)
    w.ticket.live = false
    // after the re-acquire c starts on the run slot; looking for a lease for d throws while c is still running
    await w.until(() => w.names().length > 0 && requeued)
    expect(w.names()).toEqual(['c.mjs'])
    for (let i = 0; i < 5; i++) {
      expect([...w.held], 'the run slot is still held while its child is alive').toEqual(['sqlarms-all-1'])
      await w.nap(5)
    }
    const failed = p.then(() => null, (e) => e)
    await w.finish('c.mjs') // only now may the slot go
    const err: any = await failed
    expect(err?.message).toBe('boom: lease lookup failed')
    expect(w.violations).toEqual([])
    expect(w.held.size).toBe(0)
  })

  it('an interrupt after the re-acquire: the slot stays held while its child is alive (same shape as B2)', async () => {
    const { w, p } = await parkedWorld({}, undefined, 30_000)
    p.catch(() => {})
    w.ticket.live = false
    await w.until(() => w.names().length === 2) // the run re-queues and re-acquires
    expect(w.names()).toEqual(['c.mjs', 'd.mjs'])
    const cleanup = w.fire()
    for (let i = 0; i < 5; i++) {
      expect(w.otherPolls(), 'every slot is still backed by a live child').toBe(0)
      await w.nap(5)
    }
    await w.finish('c.mjs')
    await w.finish('d.mjs')
    await cleanup
    expect(w.violations).toEqual([])
    expect(w.active.size).toBe(0)
  })
})

describe('plain --all (no parallel config)', () => {
  it('defers to a live ticket while WAITING for a slot, and never yields while running', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-prio-all-'))
    try {
      const w = world({ slots: 1 })
      const ticket = createTicket({ spec: 'short.mjs', lockOpts: { dir, pid: process.ppid }, env: {} })
      const p = w.start({ names: ['a.mjs', 'b.mjs'], lockOpts: { dir }, env: {}, parallel: null })
      await w.nap(40)
      expect(w.names()).toEqual([]) // queued behind the ticket although the slot is free
      expect(w.logs.some((l) => l.includes('deferring to priority ticket pid'))).toBe(true)
      ticket.remove() // the short run got its slot and dropped the ticket
      await w.nap(40)
      expect(w.names()).toEqual(['a.mjs'])
      createTicket({ spec: 'short2.mjs', lockOpts: { dir, pid: process.ppid }, env: {} }) // a new ticket while it runs
      await w.finish('a.mjs')
      expect(w.names()).toEqual(['b.mjs']) // no yield: the next spec starts straight away on the same slot
      await w.finish('b.mjs')
      expect((await p).executed).toBe(2)
      expect(out().some((l) => l.includes('giving up this slot'))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('active children never exceed the slot budget', () => {
  it('SIGTERM with delayed child close while another process waits: a lease is not handed over until its child has closed', async () => {
    const w = world({ slots: 2, settleMs: 30_000 }) // the children close late, but not past the run's give-up bound
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'] })
    p.catch(() => {})
    await w.flush()
    expect(w.names()).toEqual(['a.mjs', 'b.mjs'])
    const cleanup = w.fire() // SIGTERM: stop scheduling, children get their SIGTERM, but they close LATE
    for (let i = 0; i < 5; i++) {
      expect(w.otherPolls(), 'every slot is still backed by a live child').toBe(0)
      await w.nap(5)
    }
    await w.finish('b.mjs') // the lease child closes: ONLY now may its slot go to another process
    expect(w.otherPolls()).toBe(1)
    await w.finish('a.mjs')
    await cleanup
    expect(w.violations).toEqual([])
    expect(w.active.size).toBe(0)
  })
})
