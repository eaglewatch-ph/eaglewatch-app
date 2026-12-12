/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { idbClear, idbGet, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import type { QueueItem } from '@/lib/offline/queue'
import { backoffMs } from '@/lib/offline/run-queue'
import { _resetRunQueueMemoryForTests } from '@/lib/offline/run-queue'
import { registerQueueHandler, _clearHandlersForTests } from '@/lib/offline/queue-handlers'

// Retry on schedule (owner decision 2026-11-12): after EVERY drain attempt the result schedules the next
// look at the earliest moment a waiting row becomes eligible; backoff is the only throttle. Covers R5-B1
// (backoff beyond 30 s), R5-F1 (a skip while the drain is busy; a flapping online event during backoff),
// #1874 (an online event inside a row's backoff), offline, and no tight loop.

vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/local-session')>()),
  localSessionUser: () => ({ kind: 'user' as const, id: 'u1' }),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: async () => {} }))

import QueueRunner from '../QueueRunner'

beforeEach(async () => {
  _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
  vi.stubGlobal('navigator', { onLine: true })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

// IndexedDB resolves on real macrotask turns (setImmediate is not faked): settle gives a drain those turns without moving the fake clock.
const settle = async () => { for (let i = 0; i < 15; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)) }) }
// Time-sensitive spans are walked in small steps, settling after each, so a drain never runs more than one step late.
const advance = async (ms: number, step = 500) => {
  for (let left = ms; left > 0; left -= step) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(step, left)) })
    await settle()
  }
}

function row(id: string, over: Partial<QueueItem> = {}): QueueItem {
  return {
    id, formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${id}`, kind: 'formdata', payload: [['a', 'b']],
    doneUrls: [], pendingPhotos: [], label: 'L', v: 1, status: 'pending', attempts: 0, savedAt: Date.now() - 120_000, ...over,
  }
}

/** Row b waits on a gate (a drain that stays busy); row a answers via aResult(callNumber). */
function gatedSetup(aResult: (n: number) => { ok: boolean; error?: string; transient?: boolean }) {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const calls: string[] = []
  let aCalls = 0
  registerQueueHandler('f1', async (i) => {
    calls.push(i.id)
    if (i.id === 'b') { await gate; return { ok: true as const } }
    return aResult(++aCalls) as never
  })
  return { release, calls }
}

describe('QueueRunner: retry on schedule', () => {
  it('R5-B1: attempts >= 4 (backoff 32 s, beyond the old 30 s cap) is sent at the real backoff end', async () => {
    const { release, calls } = gatedSetup((n) => (n === 1 ? { ok: false, error: 'offline', transient: true } : { ok: true }))
    // attempts 3 (16 s backoff, last tried 20 s ago): sent at mount, fails again -> attempts 4 -> 32 s backoff
    await idbPut('queue', row('a', { attempts: 3, lastAttemptAt: Date.now() - 20_000 }))
    await idbPut('queue', row('b', { savedAt: Date.now() - 50_000 }))
    render(<QueueRunner />)
    await settle()
    expect(calls).toEqual(['a', 'b'])
    window.dispatchEvent(new Event('online')) // skipped while b is sending
    await settle()
    release()
    await settle()
    expect(calls).toEqual(['a', 'b'])
    await advance(31_000)
    expect(calls).toEqual(['a', 'b']) // the 30 s mark passed: nothing sent early, nothing lost
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await advance(2_000)
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('R5-F1 route 1: skips that land while the drain is busy do not lose a later backoff end', async () => {
    const sent: string[] = []
    let release!: () => void
    registerQueueHandler('f1', async (i) => {
      sent.push(i.id)
      if (i.id === 'b') await new Promise<void>((r) => { release = r })
      return { ok: true as const }
    })
    // c: attempts 5 (64 s backoff), last tried 10 s ago -> eligible in 54 s; b keeps the drain busy
    await idbPut('queue', row('b', { savedAt: Date.now() - 50_000 }))
    await idbPut('queue', row('c', { attempts: 5, lastAttemptAt: Date.now() - 10_000, savedAt: Date.now() - 40_000 }))
    render(<QueueRunner />)
    await settle()
    expect(sent).toEqual(['b'])
    window.dispatchEvent(new Event('online')) // both skipped: one drain per tab
    window.dispatchEvent(new Event(QUEUE_RETRY_EVENT))
    await settle()
    release()
    await settle()
    expect(sent).toEqual(['b'])
    await advance(52_000)
    expect(sent).toEqual(['b']) // c is still backing off
    await advance(3_000)
    expect(sent).toEqual(['b', 'c'])
    expect(await idbGet<QueueItem>('queue', 'c')).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('R5-F1 route 2: a flapping online event during backoff does not lose the look at the backoff end', async () => {
    const { release, calls } = gatedSetup((n) => (n === 1 ? { ok: false, error: 'offline', transient: true } : { ok: true }))
    await idbPut('queue', row('a', { savedAt: Date.now() - 60_000 }))
    await idbPut('queue', row('b', { savedAt: Date.now() - 50_000 }))
    render(<QueueRunner />)
    await settle()
    expect(calls).toEqual(['a', 'b']) // a failed at t0: 4 s backoff
    window.dispatchEvent(new Event('online')) // skipped
    await settle()
    await advance(1_000)
    release() // b finishes at +1 s: the drain schedules a's backoff end (+4 s)
    await settle()
    await advance(1_000)
    window.dispatchEvent(new Event('online')) // +2 s: an unskipped drain; a is still backing off
    await settle()
    expect(calls).toEqual(['a', 'b'])
    await advance(2_500) // past +4 s
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
  })

  it('#1874: an online event inside a row\'s backoff sends the row at its backoff end, with no further trigger', async () => {
    const handler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', handler)
    // attempts 3: 16 s backoff, last tried 1 s ago. The phone is offline at mount, so the mount drain does nothing.
    await idbPut('queue', row('a', { attempts: 3, lastAttemptAt: Date.now() - 1_000 }))
    vi.stubGlobal('navigator', { onLine: false })
    render(<QueueRunner />)
    await settle()
    await advance(2_000)
    vi.stubGlobal('navigator', { onLine: true })
    window.dispatchEvent(new Event('online')) // connectivity returns inside the backoff
    await settle()
    expect(handler).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await advance(12_000)
    expect(handler).not.toHaveBeenCalled() // ~14 s since the last attempt: still inside 16 s
    await advance(3_000)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
  })

  it('offline: nothing is scheduled, the timer that was pending is dropped, and the online event resumes', async () => {
    const handler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', handler)
    await idbPut('queue', row('a', { attempts: 3, lastAttemptAt: Date.now() - 1_000 })) // sendable in ~15 s
    render(<QueueRunner />)
    await settle()
    expect(vi.getTimerCount()).toBeGreaterThan(0) // mount drain (online) scheduled the backoff end
    vi.stubGlobal('navigator', { onLine: false })
    await advance(20_000) // the timer fires while offline: no send, no new timer
    expect(handler).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await advance(10 * 60_000, 5_000)
    expect(handler).not.toHaveBeenCalled()
    vi.stubGlobal('navigator', { onLine: true })
    window.dispatchEvent(new Event('online'))
    await settle()
    expect(handler).toHaveBeenCalledTimes(1)
  })

  // 1800 fake-timer steps with real IndexedDB turns: slow on a busy machine, well inside this limit in CI.
  it('no tight loop: a row that fails transiently forever follows the backoff curve (2 s * 2^n, max 5 min) over 30 minutes', { timeout: 60_000 }, async () => {
    const times: number[] = []
    registerQueueHandler('f1', async () => { times.push(Date.now()); return { ok: false as const, error: 'offline', transient: true } })
    await idbPut('queue', row('a'))
    render(<QueueRunner />)
    await advance(30 * 60_000, 1_000)
    // backoffs after attempt n: 4, 8, 16, 32, 64, 128, 256 s, then 300 s each: 8 + (1800 - 508) / 300 -> 12 or 13 sends
    expect(times.length).toBeGreaterThanOrEqual(11)
    expect(times.length).toBeLessThanOrEqual(14)
    times.slice(1).forEach((t, i) => {
      const gap = t - times[i]
      expect(gap).toBeGreaterThanOrEqual(backoffMs(i + 1)) // never before the backoff end
      expect(gap).toBeLessThanOrEqual(backoffMs(i + 1) + 2_000) // and not late either
    })
    expect(vi.getTimerCount()).toBe(1) // still exactly one timer: the next retry
  })
})
