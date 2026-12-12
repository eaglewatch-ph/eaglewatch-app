// The parallel path of runSpecs (scripts/lib/sql-arms-run-all.mjs; cache follow-ups, Item 2): in-process, over a FAKE exec (children
// the test closes by hand) and FAKE locks (a Set of held slot names). Two invariants are checked at EVERY step by the fakes themselves:
//   - active children <= locks held by this run (the run's own slot + its leases)  => "concurrency never exceeds held leases + 1";
//   - a lease is only ever given back after its child CLOSED (checked on every release).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runSpecs } from '../lib/sql-arms-run-all.mjs'

type Child = { name: string; closed: boolean; opts: any; resolve: (code: number) => void }

function world({ slots = 3, preheld = [] as string[] } = {}) {
  const held = new Set<string>(preheld)
  const violations: string[] = []
  const children: Child[] = []
  const active = new Set<Child>()
  const lines: string[] = []
  let interrupted = false
  let interruptCalls = 0
  let tryAcquireCalls = 0
  let cleanup: (() => Promise<void>) | null = null
  const mine = new Set<string>() // locks THIS run holds (not the preheld ones)

  const check = (what: string) => {
    if (active.size > mine.size) violations.push(`${what}: ${active.size} active children but only ${mine.size} locks held`)
  }
  const locks = {
    tryAcquire: (name: string) => {
      tryAcquireCalls++
      if (held.has(name)) return { acquired: false, owner: { pid: 9 } }
      held.add(name); mine.add(name)
      return { acquired: true, lock: { name } }
    },
    release: (l: { name: string }) => { held.delete(l.name); mine.delete(l.name); check(`release ${l.name}`) },
  }
  const exec = {
    run: (_cmd: string, args: string[], opts: any) => {
      if (interrupted) return new Promise(() => {})
      const name = String(args[1]).split('/').pop()!
      return new Promise((resolve) => {
        const c: Child = { name, closed: false, opts, resolve: () => {} }
        children.push(c)
        active.add(c)
        opts.onSpawn?.(c)
        check(`spawn ${name}`)
        c.resolve = (code: number) => {
          if (c.closed) return
          c.closed = true
          active.delete(c)
          if (active.size === 0) settledWaiters.splice(0).forEach((w) => w())
          opts.onClose?.(c)
          if (!interrupted) resolve({ code, stdout: `out ${name}\n`, stderr: code === 0 ? '' : `err ${name}\n`, timedOut: false })
        }
      })
    },
    interrupt: () => { interrupted = true; interruptCalls++; return active.size },
    inFlightPids: () => [...active].map((_, i) => 1000 + i),
    settled: () => (active.size === 0 ? Promise.resolve() : new Promise<void>((r) => { settledWaiters.push(r) })),
  }
  const settledWaiters: (() => void)[] = []
  const extra = {
    tryTake: vi.fn(() => {
      for (let i = 1; i <= slots; i++) {
        const l = locks.tryAcquire(`sqlarms-all-${i}`)
        if (l.acquired) return l.lock
      }
      return null
    }),
    release: vi.fn((lease: { name: string }) => locks.release(lease)),
  }
  const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
  const names = () => [...active].map((c) => c.name).sort()
  const byName = (n: string) => children.find((c) => c.name === n && !c.closed)!
  const finish = async (n: string, code = 0) => { byName(n).resolve(code); await flush() }
  return {
    held, violations, children, active, lines, locks, extra, flush, names, finish, byName,
    fire: async () => { exec.interrupt(); const p = cleanup!(); await flush(); return p },
    interrupted: () => interrupted,
    interruptCalls: () => interruptCalls,
    tryAcquireCalls: () => tryAcquireCalls,
    start(opts: Record<string, any> = {}) {
      return runSpecs({
        runnerEntry: '/runner.mjs',
        names: opts.names ?? [],
        slot: { slots, waitMs: 1000, pollMs: 1, log: () => {} },
        locks,
        parallel: opts.parallel === null ? undefined : { max: 2, solo: () => false, extra, retryMs: 5, ...opts.parallel },
        internals: {
          createExec: (() => exec) as any,
          installInterruptHandlers: (({ cleanup: c }: { cleanup: () => Promise<void> }) => { cleanup = c }) as any,
          settleMs: opts.settleMs ?? 40,
        },
        ...Object.fromEntries(Object.entries(opts).filter(([k]) => !['names', 'parallel', 'settleMs'].includes(k))),
      })
    },
  }
}

let logSpy: ReturnType<typeof vi.spyOn>
let errSpy: ReturnType<typeof vi.spyOn>
const out = (): string[] => logSpy.mock.calls.map((c: unknown[]) => c.join(' '))
beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { logSpy.mockRestore(); errSpy.mockRestore() })

const N5 = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'e.mjs']

describe('parallel scheduler: concurrency and leases', () => {
  it('never runs more than max at once, nor more than held leases + 1, and hands every lease back', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: N5 })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs', 'b.mjs']) // max 2 although a THIRD slot is free
    expect(w.held.size).toBe(2)
    await w.finish('a.mjs')
    expect(w.names()).toEqual(['b.mjs', 'c.mjs'])
    await w.finish('c.mjs')
    await w.finish('b.mjs')
    expect(w.names()).toEqual(['d.mjs', 'e.mjs'])
    await w.finish('d.mjs')
    await w.finish('e.mjs')
    const r = await p
    expect(r.executed).toBe(5)
    expect(w.violations).toEqual([])
    expect(w.held.size).toBe(0) // the run's slot and every lease are back
    expect(out()).toContain('sql-arms: up to 2 specs at once (extra slots only when free)')
  })

  it('an extra lease is taken only when one is free and the scheduler never waits for one', async () => {
    const w = world({ slots: 2, preheld: ['sqlarms-all-2'] }) // another process holds the second slot
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'] })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs']) // no lease: b is NOT started, and nothing blocks
    expect(w.extra.tryTake).toHaveBeenCalled()
    await w.finish('a.mjs')
    expect(w.names()).toEqual(['b.mjs'])
    w.held.delete('sqlarms-all-2') // the other process finishes: the next look finds a free slot (no completion needed)
    await new Promise((r) => setTimeout(r, 30))
    await w.flush()
    expect(w.names()).toEqual(['b.mjs', 'c.mjs'])
    await w.finish('b.mjs')
    await w.finish('c.mjs')
    await p
    expect(w.violations).toEqual([])
    expect(w.held.has('sqlarms-all-2')).toBe(false)
  })

  it('a lease is released the moment ITS child closes (while its sibling still runs), not before', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: ['a.mjs', 'b.mjs'] })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs', 'b.mjs'])
    expect(w.extra.release).not.toHaveBeenCalled()
    await w.finish('b.mjs') // the extra child
    expect(w.extra.release).toHaveBeenCalledTimes(1)
    expect(w.held.size).toBe(1) // only the run's own slot remains
    await w.finish('a.mjs')
    await p
    expect(w.violations).toEqual([])
  })

  it('a failing spec does not cancel its sibling; lines come in completion order; failure replay data is kept', async () => {
    const w = world()
    const p = w.start({ names: ['a.mjs', 'b.mjs'] })
    await w.flush()
    await w.finish('b.mjs', 1)
    await w.finish('a.mjs', 0)
    const r = await p
    expect(r.executed).toBe(2)
    expect(r.failures).toEqual([{ name: 'b.mjs', out: 'out b.mjs\nerr b.mjs\n', status: 1 }])
    const pf = out().filter((l) => /^(PASS|FAIL)/.test(l))
    expect(pf[0]).toMatch(/^FAIL +\d+s +b\.mjs$/)
    expect(pf[1]).toMatch(/^PASS +\d+s +a\.mjs$/)
  })

  it('skip lines are printed and counted, and are never run', async () => {
    const w = world()
    const p = w.start({ names: ['a.mjs', 'b.mjs'], skip: (n: string) => (n === 'a.mjs' ? 'CACHED  a.mjs' : null) })
    await w.flush()
    expect(w.names()).toEqual(['b.mjs'])
    await w.finish('b.mjs')
    const r = await p
    expect(r).toMatchObject({ executed: 1, skipped: 1 })
    expect(out()).toContain('CACHED  a.mjs')
  })

  it('onResult is awaited per spec and its call carries the spec result; a slow onResult keeps the worker busy', async () => {
    const w = world()
    const seen: string[] = []
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'], onResult: async (r: any) => { seen.push(r.name); if (r.name === 'a.mjs') await gate } })
    await w.flush()
    await w.finish('a.mjs') // a's onResult is pending: b is running, c must NOT start (max 2 workers: a's worker is still busy)
    expect(w.names()).toEqual(['b.mjs'])
    release()
    await w.flush()
    expect(w.names()).toEqual(['b.mjs', 'c.mjs'])
    await w.finish('b.mjs')
    await w.finish('c.mjs')
    await p
    expect(seen.sort()).toEqual(['a.mjs', 'b.mjs', 'c.mjs'])
  })
})

describe('parallel scheduler: solo specs', () => {
  it('solo specs run one at a time with nothing else running, after the whole non-solo batch', async () => {
    const w = world({ slots: 3 })
    const solo = new Set(['s1.mjs', 's2.mjs'])
    const order = ['s1.mjs', 'a.mjs', 'b.mjs', 's2.mjs', 'c.mjs']
    const p = w.start({ names: order, parallel: { solo: (n: string) => solo.has(n) } })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs', 'b.mjs'])
    await w.finish('a.mjs')
    expect(w.names()).toEqual(['b.mjs', 'c.mjs'])
    await w.finish('b.mjs')
    expect(w.names()).toEqual(['c.mjs']) // not a solo yet: the batch has not drained
    await w.finish('c.mjs')
    expect(w.names()).toEqual(['s1.mjs'])
    expect(w.held.size).toBe(1) // alone: leases are all back
    await w.finish('s1.mjs')
    expect(w.names()).toEqual(['s2.mjs'])
    await w.finish('s2.mjs')
    await p
    expect(w.violations).toEqual([])
  })

  it('the solo predicate is consulted when scheduling starts (after afterSlot), so a spec that became solo is solo', async () => {
    const w = world()
    const solo = new Set<string>()
    const p = w.start({ names: ['a.mjs', 'b.mjs'], afterSlot: () => { solo.add('b.mjs') }, parallel: { solo: (n: string) => solo.has(n) } })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs']) // b waits for a
    await w.finish('a.mjs')
    expect(w.names()).toEqual(['b.mjs'])
    await w.finish('b.mjs')
    await p
  })
})

describe('parallel scheduler: when the run stops', () => {
  it('SIGTERM with a run() that never settles: leases are released as each child CLOSES (delayed), exit follows', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: N5, settleMs: 5_000 })
    p.catch(() => {})
    await w.flush()
    expect(w.names()).toEqual(['a.mjs', 'b.mjs'])
    const cleanup = w.fire() // exec.interrupt() then the handler's cleanup
    await w.flush()
    expect(w.held.size).toBe(2) // nobody has closed yet: nothing is released
    expect(w.extra.release).not.toHaveBeenCalled()
    await w.finish('b.mjs') // the extra child closes late
    expect(w.extra.release).toHaveBeenCalledTimes(1)
    expect(w.held.size).toBe(1)
    expect(w.names()).toEqual(['a.mjs'])
    await w.finish('a.mjs')
    await cleanup
    expect(w.violations).toEqual([])
    expect(w.children).toHaveLength(2) // nothing new was started after the signal
    expect(w.extra.tryTake).toHaveBeenCalledTimes(1) // the one lease; no look for another after the signal
  })

  it('SIGTERM with a child that never closes: after the bound the leftover lease is released and cleanup completes', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: N5, settleMs: 30 })
    p.catch(() => {})
    await w.flush()
    const t0 = Date.now()
    await w.fire()
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25)
    expect(w.extra.release).toHaveBeenCalledTimes(1) // released by the leftovers sweep, though the child is still open
    expect(errSpy.mock.calls.flat().join(' ')).toContain('still running after')
  })

  it('a throwing onResult: siblings are drained first (lease held until they close), then everything is released and the error is rethrown', async () => {
    const w = world({ slots: 3 })
    const boom = new Error('publish blew up')
    const p = w.start({ names: N5, settleMs: 5_000, onResult: async () => { throw boom } })
    const settled = p.then(() => 'resolved', (e: unknown) => e)
    await w.flush()
    await w.finish('a.mjs') // the base child; its onResult throws
    expect(w.names()).toEqual(['b.mjs']) // nothing new is scheduled
    expect(w.held.size).toBe(2) // b's lease is still held: its child is alive
    expect(w.extra.release).not.toHaveBeenCalled()
    await w.finish('b.mjs')
    expect(await settled).toBe(boom)
    expect(w.violations).toEqual([])
    expect(w.held.size).toBe(0)
    expect(w.children.map((c) => c.name)).toEqual(['a.mjs', 'b.mjs'])
  })

  it('a throwing scheduler hook (tryTake): stop, drain siblings, SIGTERM them after the bound, release, rethrow', async () => {
    const w = world({ slots: 3 })
    let calls = 0
    const tryTake = vi.fn(() => { if (++calls === 1) throw new Error('lock dir vanished'); return null })
    const p = w.start({ names: N5, settleMs: 30, parallel: { extra: { tryTake, release: w.extra.release } } })
    const settled = p.then(() => 'resolved', (e: unknown) => e)
    await w.flush()
    // a runs (base); the extra look threw; a is still alive, so the run waits for it, then SIGTERMs it after the bound
    while (w.interruptCalls() === 0) await new Promise((r) => setTimeout(r, 5)) // the bound passed: SIGTERM
    w.byName('a.mjs').resolve(143) // it exits on the SIGTERM
    const e = await settled
    expect(e).toMatchObject({ message: 'lock dir vanished' })
    expect(w.violations).toEqual([])
  })

  it('a pending lease whose child never spawned (interrupted before spawn) is swept by the leftovers release', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: ['a.mjs', 'b.mjs'], settleMs: 20, beforeSpec: async (n: string) => { if (n === 'b.mjs') await new Promise((r) => setTimeout(r, 50)); return [] } })
    p.catch(() => {})
    await w.flush()
    expect(w.held.size).toBe(2) // b holds a lease while its beforeSpec is pending
    await w.fire() // interrupt: a closes never (settleMs bound), the pending lease is swept
    expect(w.extra.release).toHaveBeenCalledTimes(1)
  })

  it('beforeSpec throwing releases the lease that was taken for that spec at once', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: ['a.mjs', 'b.mjs'], settleMs: 20, beforeSpec: async (n: string) => { if (n === 'b.mjs') throw new Error('no attempt id'); return [] } })
    const settled = p.then(() => 'resolved', (e: unknown) => e)
    await w.flush()
    expect(w.extra.release).toHaveBeenCalledTimes(1)
    await w.finish('a.mjs')
    expect(await settled).toMatchObject({ message: 'no attempt id' })
    expect(w.held.size).toBe(0)
  })
})

describe('parallel scheduler: hooks for priority tickets (unused today)', () => {
  it('beforeExtraLease returning false => no extra lease is taken; onWorkerIdle is called each time a worker goes idle', async () => {
    const w = world()
    const idle = vi.fn()
    const p = w.start({ names: ['a.mjs', 'b.mjs'], parallel: { beforeExtraLease: () => false, onWorkerIdle: idle } })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs'])
    expect(w.extra.tryTake).not.toHaveBeenCalled()
    await w.finish('a.mjs')
    expect(idle).toHaveBeenCalledTimes(1)
    await w.finish('b.mjs')
    await p
    expect(idle).toHaveBeenCalledTimes(2)
  })
})

describe('without `parallel` the loop is the sequential one', () => {
  it('one spec at a time, no header, no lease is ever asked for, lines in order', async () => {
    const w = world({ slots: 3 })
    const p = w.start({ names: ['a.mjs', 'b.mjs', 'c.mjs'], parallel: null })
    await w.flush()
    expect(w.names()).toEqual(['a.mjs'])
    await w.finish('a.mjs')
    expect(w.names()).toEqual(['b.mjs'])
    await w.finish('b.mjs', 1)
    await w.finish('c.mjs')
    const r = await p
    expect(r).toMatchObject({ executed: 3, skipped: 0 })
    expect(r.failures.map((f: { name: string }) => f.name)).toEqual(['b.mjs'])
    expect(w.tryAcquireCalls()).toBe(1) // only the run's own slot
    expect(w.extra.tryTake).not.toHaveBeenCalled()
    expect(out().some((l) => l.includes('specs at once'))).toBe(false)
    expect(out().filter((l) => /^(PASS|FAIL)/.test(l)).map((l) => l.split(/\s+/).pop())).toEqual(['a.mjs', 'b.mjs', 'c.mjs'])
  })
})
