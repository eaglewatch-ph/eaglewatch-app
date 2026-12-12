/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { idbClear, idbGet, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { SENDING_LEASE_MS, type QueueItem } from '@/lib/offline/queue'
import { _resetRunQueueMemoryForTests } from '@/lib/offline/run-queue'
import { registerQueueHandler, _clearHandlersForTests } from '@/lib/offline/queue-handlers'

// Flakes at the 15 s default under heavy machine load (real run-queue + fake-indexeddb); passes alone.
vi.setConfig({ testTimeout: 60_000 })

// R2-F1: a drain that was skipped (another tab holds the Web Lock) must not cancel this tab's
// re-check timer, and must schedule one, so a surviving tab picks up rows a closed tab left behind.
// Real run-queue + QueueRunner against fake-indexeddb, a fake navigator.locks and fake timers.

vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/local-session')>()),
  localSessionUser: () => ({ kind: 'user' as const, id: 'u1' }),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: async () => {} }))

import QueueRunner from '../QueueRunner'

let lockHeldElsewhere = false
const lockRequests = vi.fn()

beforeEach(async () => {
  _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
  lockHeldElsewhere = false
  lockRequests.mockClear()
  vi.stubGlobal('navigator', {
    onLine: true,
    locks: {
      request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => {
        lockRequests()
        return cb(lockHeldElsewhere ? null : { name: 'x' })
      },
    },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

// IndexedDB resolves on real macrotask turns, so poll rather than jump.
const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => { await vi.advanceTimersByTimeAsync(10) }) }
// A re-check's drain needs real IndexedDB turns between timers, so long spans are walked in 10 s steps.
const advance = async (ms: number) => {
  for (let left = ms; left > 0; left -= 10_000) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(10_000, left)) })
    await settle()
  }
}

// Small steps without moving the clock between IndexedDB turns: one look per scheduled second.
const fine = async (ms: number) => {
  for (let left = ms; left > 0; left -= 500) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(500, left)) })
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)) })
  }
}

function row(over: Partial<QueueItem> & { id: string }): QueueItem {
  const now = Date.now()
  return {
    formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${over.id}`, kind: 'formdata', payload: [['a', 'b']],
    doneUrls: [], pendingPhotos: [], label: 'L', v: 1, status: 'pending', attempts: 0, savedAt: now - 120_000, ...over,
  }
}

describe('QueueRunner: skipped drains (R2-F1)', () => {
  it('two tabs: the lock holder dies mid-send; the surviving tab re-checks, waits out the lease, then sends', async () => {
    const handler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', handler)
    // Tab Z won the lock and marked B 'sending' just now; this tab (Y) is skipped.
    await idbPut('queue', row({ id: 'b', status: 'sending', sendingAt: Date.now() }))
    lockHeldElsewhere = true
    render(<QueueRunner />)
    await settle()
    expect(handler).not.toHaveBeenCalled()

    // Timing: B's lease (5 min) is longer than the 30 s lock-held wait, so Y's look is set for the lease
    // end (cap 5 min), not +30 s; a lease cannot be reclaimed earlier anyway.
    await advance(10_000)
    lockHeldElsewhere = false // Z is closed: its lock is released, B is an orphan with a fresh lease
    await advance(25_000) // no look yet (+35 s): nothing could be reclaimed before the lease runs out
    expect(handler).not.toHaveBeenCalled()
    expect((await idbGet<QueueItem>('queue', 'b'))?.status).toBe('sending')

    // At the 5 min mark Y looks (the lease has 1 ms left, so it only reschedules at the 1 s floor), then
    // reclaims and sends B once the lease has run out.
    await advance(SENDING_LEASE_MS)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await idbGet<QueueItem>('queue', 'b')).toBeUndefined()

    await advance(10 * 60_000)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('an existing timer survives an online event whose drain is skipped, and still fires', async () => {
    const handler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', handler)
    await idbPut('queue', row({ id: 'a', status: 'sending', sendingAt: Date.now() - SENDING_LEASE_MS + 60_000 }))
    render(<QueueRunner />)
    await settle() // mount drain: lease fresh, timer set for ~60 s
    expect(handler).not.toHaveBeenCalled()

    lockHeldElsewhere = true
    window.dispatchEvent(new Event('online')) // Z wins the lock; this tab's drain is skipped
    await settle()
    lockHeldElsewhere = false // Z finishes/dies before the lease ends
    await advance(61_000)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
  })

  it('two tabs: the lock holder dies with only pending rows left; the surviving tab sends them at its next 30 s look', async () => {
    const handler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', handler)
    await idbPut('queue', row({ id: 'p' }))
    lockHeldElsewhere = true
    render(<QueueRunner />)
    await settle()
    expect(handler).not.toHaveBeenCalled()
    lockHeldElsewhere = false // Z died without sending p
    await fine(25_000)
    expect(handler).not.toHaveBeenCalled() // a slow look: not before 30 s
    await fine(6_000)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await idbGet<QueueItem>('queue', 'p')).toBeUndefined()
  })

  it('no tight loop: while the lock is held elsewhere the tab looks every 30 s, and the loop ends when the holder lets go', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await idbPut('queue', row({ id: 'a', status: 'sending', sendingAt: Date.now() - 2 * SENDING_LEASE_MS }))
    lockHeldElsewhere = true
    render(<QueueRunner />)
    await settle()
    expect(lockRequests).toHaveBeenCalledTimes(1)
    await fine(10 * 60_000)
    // mount drain + one look every 30 s for 10 minutes (the 1 s floor applies only to a tab that ran the drain)
    expect(lockRequests.mock.calls.length).toBeGreaterThanOrEqual(19)
    expect(lockRequests.mock.calls.length).toBeLessThanOrEqual(22)
    // the other tab lets go: the next look sends the row, then the loop ends
    lockHeldElsewhere = false
    await fine(31_000)
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
    const done = lockRequests.mock.calls.length
    await advance(10 * 60_000)
    expect(lockRequests.mock.calls.length).toBe(done)
  })
})
