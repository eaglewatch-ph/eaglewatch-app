/**
 * @vitest-environment jsdom
 */
// lib/offline/__tests__/use-queue-pending.test.ts
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

type FakeRow = { id: string; userId: string; status: string; savedAt: number; sendingAt?: number }
const q = vi.hoisted(() => {
  const savedAt = Date.now() - 60_000
  return {
    base: [
      { id: '1', userId: 'me', status: 'pending', savedAt },
      { id: '2', userId: 'me', status: 'sending', savedAt, sendingAt: Date.now() },
      { id: '3', userId: 'other', status: 'pending', savedAt },
      { id: '4', userId: 'me', status: 'failed', savedAt },
    ] as FakeRow[],
    rows: [] as FakeRow[],
    fail: false,
  }
})
q.rows = q.base

// Real lease helpers (isSendingLeaseExpired, nextLeaseExpiry); only the IndexedDB read and the pub/sub are faked.
vi.mock('@/lib/offline/queue', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/queue')>()),
  listQueue: async () => { if (q.fail) throw new Error('idb'); return q.rows },
  subscribeQueueChange: () => () => {},
}))

import { countWaiting, useQueuePending } from '../use-queue-pending'

describe('useQueuePending', () => {
  it('starts unloaded, then counts every waiting item when no user is given', async () => {
    const { result } = renderHook(() => useQueuePending())
    expect(result.current.loaded).toBe(false)
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.pending).toBe(3)
    expect(result.current.sending).toBe(true)
  })

  it("counts only the given user's waiting items", async () => {
    const { result } = renderHook(() => useQueuePending({ userId: 'other' }))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.pending).toBe(1)
    expect(result.current.sending).toBe(false)
  })

  it('a failed read counts as loaded with nothing waiting', async () => {
    q.fail = true
    const { result } = renderHook(() => useQueuePending({ userId: 'me' }))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.pending).toBe(0)
    q.fail = false
  })
})

describe('useQueuePending: an orphaned sending row (R1-F2)', () => {
  afterEach(() => { vi.useRealTimers(); q.rows = q.base })

  it('does not report "sending" for a row whose lease expired, but still counts it as waiting', async () => {
    const lease = 5 * 60 * 1000
    q.rows = [{ id: 'o', userId: 'someone-else', status: 'sending', savedAt: Date.now() - 1000, sendingAt: Date.now() - lease - 1000 }]
    const { result } = renderHook(() => useQueuePending())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.pending).toBe(1)
    expect(result.current.sending).toBe(false)
  })

  it('stops reporting "sending" when a fresh lease runs out, without any queue change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    q.rows = [{ id: 'o', userId: 'me', status: 'sending', savedAt: Date.now(), sendingAt: Date.now() - 4 * 60 * 1000 }]
    const { result } = renderHook(() => useQueuePending())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.sending).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 1000 + 5) })
    expect(result.current.sending).toBe(false)
    expect(result.current.pending).toBe(1)
  })
})

describe('countWaiting', () => {
  it('reads fresh and filters by user', async () => {
    expect(await countWaiting('me')).toBe(2)
    expect(await countWaiting()).toBe(3)
  })
})
