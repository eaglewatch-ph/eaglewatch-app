// On 2026-10-12 seven to nine sessions ran `verify-sql-arms.mjs --all` at once on one Mac and two full verifies hit
// the 30-minute step cap with zero failing arms. The slot queue lets N run and makes the rest wait. What these pin:
// at most N hold a slot, a waiter gets in the moment one frees, a dead holder never blocks the queue, waiting too long
// FAILS (never runs anyway), and a bad knob is refused rather than read as the default.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as locks from '../pipeline/lib/locks.mjs'
import { DEFAULT_PARALLEL, DEFAULT_SLOTS, DEFAULT_WAIT_MIN, SlotTimeoutError, parallelConfig, slotConfig, tryTakeExtra, withSqlArmsSlot } from '../lib/sql-arms-slots.mjs'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-slots-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const opts = (extra: Record<string, unknown> = {}) => ({
  locks,
  slots: 2,
  waitMs: 60_000,
  pollMs: 5,
  log: () => {},
  ...extra,
  lockOpts: { dir, ...((extra.lockOpts as object) ?? {}) },
})

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('withSqlArmsSlot', () => {
  it('runs at most N at once; the next waits and gets in the moment a slot frees', async () => {
    const gates = [deferred(), deferred(), deferred()]
    let running = 0
    let peak = 0
    const order: string[] = []
    const job = (i: number) => withSqlArmsSlot(async (slot: string) => {
      running++; peak = Math.max(peak, running); order.push(`start ${i} ${slot}`)
      await gates[i].promise
      running--; order.push(`end ${i}`)
      return i
    }, opts())

    const p0 = job(0)
    const p1 = job(1)
    await new Promise((r) => setTimeout(r, 30))
    const p2 = job(2)
    await new Promise((r) => setTimeout(r, 30))
    expect(order).toEqual(['start 0 sqlarms-all-1', 'start 1 sqlarms-all-2']) // the third is queued

    gates[1].resolve()
    await p1
    await new Promise((r) => setTimeout(r, 30))
    expect(order.at(-1)).toBe('start 2 sqlarms-all-2') // took the slot that freed
    gates[0].resolve(); gates[2].resolve()
    expect(await Promise.all([p0, p2])).toEqual([0, 2])
    expect(peak).toBe(2)
  })

  it('releases the slot when fn throws, and the error reaches the caller', async () => {
    await expect(withSqlArmsSlot(async () => { throw new Error('arm failed') }, opts({ slots: 1 }))).rejects.toThrow('arm failed')
    expect(locks.inspect('sqlarms-all-1', { dir })).toBeNull()
    expect(await withSqlArmsSlot(async () => 'next', opts({ slots: 1 }))).toBe('next')
  })

  it('a slot held by a dead PID on this machine is reclaimed, so a killed run never blocks the queue', async () => {
    const dead = locks.tryAcquire('sqlarms-all-1', { dir, pid: 999_999, isAlive: () => false })
    expect(dead.acquired).toBe(true)
    const got = await withSqlArmsSlot(async (slot: string) => slot, opts({ slots: 1, lockOpts: { isAlive: (pid: number) => pid !== 999_999 } }))
    expect(got).toBe('sqlarms-all-1')
  })

  it('waiting past waitMs FAILS naming the holders, and never runs fn', async () => {
    const held = locks.tryAcquire('sqlarms-all-1', { dir })
    expect(held.acquired).toBe(true)
    let ran = false
    const err = await withSqlArmsSlot(async () => { ran = true }, opts({ slots: 1, waitMs: 40 })).catch((e) => e)
    expect(err).toBeInstanceOf(SlotTimeoutError)
    expect(err.message).toContain(`pid ${process.pid}`)
    expect(ran).toBe(false)
    if (held.acquired) locks.release(held.lock)
  })

  it('says why it is waiting (holders named) so a slow verify is not a mystery', async () => {
    const held = locks.tryAcquire('sqlarms-all-1', { dir })
    const lines: string[] = []
    const p = withSqlArmsSlot(async () => 'ok', opts({ slots: 1, log: (l: string) => lines.push(l) }))
    await new Promise((r) => setTimeout(r, 30))
    if (held.acquired) locks.release(held.lock)
    expect(await p).toBe('ok')
    expect(lines[0]).toMatch(new RegExp(`all 1 slots busy \\(pid ${process.pid}\\)`))
  })
})

describe('slotConfig', () => {
  it('defaults to 2 slots and a 45-minute wait', () => {
    expect(slotConfig({})).toEqual({ slots: DEFAULT_SLOTS, waitMs: DEFAULT_WAIT_MIN * 60_000 })
    expect(DEFAULT_SLOTS).toBe(2)
  })

  it('reads the knobs', () => {
    expect(slotConfig({ SQLARMS_SLOTS: '1', SQLARMS_SLOT_WAIT_MIN: '10' })).toEqual({ slots: 1, waitMs: 600_000 })
  })

  it.each([['SQLARMS_SLOTS', '0'], ['SQLARMS_SLOTS', '9'], ['SQLARMS_SLOTS', 'two'], ['SQLARMS_SLOT_WAIT_MIN', '0'], ['SQLARMS_SLOT_WAIT_MIN', '1.5']])(
    'refuses %s=%s instead of silently using the default',
    (k, v) => { expect(() => slotConfig({ [k]: v })).toThrow(RangeError) },
  )
})

describe('parallelConfig (SQLARMS_PARALLEL)', () => {
  it('defaults to 2, reads 1-3, and refuses anything else', () => {
    expect(parallelConfig({})).toBe(DEFAULT_PARALLEL)
    expect(DEFAULT_PARALLEL).toBe(2)
    expect([1, 2, 3].map((n) => parallelConfig({ SQLARMS_PARALLEL: String(n) }))).toEqual([1, 2, 3])
    for (const bad of ['0', '4', 'two', '1.5', '-1']) expect(() => parallelConfig({ SQLARMS_PARALLEL: bad }), bad).toThrow(RangeError)
  })
})

describe('tryTakeExtra', () => {
  it('is one non-blocking pass: a lease on the first FREE slot (never the one this process holds), then null when all are taken', async () => {
    const lines: string[] = []
    await withSqlArmsSlot(async (own: string) => {
      expect(own).toBe('sqlarms-all-1')
      const t0 = Date.now()
      const a = tryTakeExtra({ locks, slots: 3, lockOpts: { dir } })
      const b = tryTakeExtra({ locks, slots: 3, lockOpts: { dir } })
      const none = tryTakeExtra({ locks, slots: 3, lockOpts: { dir } })
      expect([a?.name, b?.name, none]).toEqual(['sqlarms-all-2', 'sqlarms-all-3', null])
      expect(Date.now() - t0).toBeLessThan(500) // it did not wait
      expect(locks.inspect('sqlarms-all-2', { dir })).not.toBeNull()
      locks.release(a!.lock)
      expect(locks.inspect('sqlarms-all-2', { dir })).toBeNull()
      expect(tryTakeExtra({ locks, slots: 3, lockOpts: { dir } })?.name).toBe('sqlarms-all-2') // free again
      lines.push('ok')
    }, opts({ slots: 3 }))
    expect(lines).toEqual(['ok'])
  })

  it('SQLARMS_SLOTS=1 means no extra slot exists', async () => {
    await withSqlArmsSlot(async () => { expect(tryTakeExtra({ locks, slots: 1, lockOpts: { dir } })).toBeNull() }, opts({ slots: 1 }))
  })

  it('a slot held by a dead PID is reclaimed for the lease', () => {
    const dead = locks.tryAcquire('sqlarms-all-1', { dir, pid: 999_999, isAlive: () => false })
    expect(dead.acquired).toBe(true)
    const lease = tryTakeExtra({ locks, slots: 1, lockOpts: { dir, isAlive: (pid: number) => pid !== 999_999 } })
    expect(lease?.name).toBe('sqlarms-all-1')
    locks.release(lease!.lock)
  })
})
