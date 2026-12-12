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

// The tab was closed mid-send and reopened a minute later. The mount drain
// skips the row (fresh lease); the runner must pick it up once the lease runs out.

vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/local-session')>()),
  localSessionUser: () => ({ kind: 'user' as const, id: 'u1' }),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: async () => {} }))

import QueueRunner from '../QueueRunner'

beforeEach(async () => {
  _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('QueueRunner: reopened before the sending lease expired (R1-B1)', () => {
  it('reclaims and sends the interrupted row once, when the lease runs out', async () => {
    const handler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', handler)
    const now = Date.now()
    await idbPut('queue', {
      id: 'a', formId: 'f1', userId: 'u1', clientSubmissionId: 'cs', kind: 'formdata', payload: [['a', 'b']],
      doneUrls: [], pendingPhotos: [], label: 'L', v: 1, status: 'sending', attempts: 0,
      savedAt: now - 120_000, sendingAt: now - 60_000, // one minute into the five-minute lease
    } satisfies QueueItem)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    render(<QueueRunner />)
    // Let the mount drain run (IndexedDB resolves on real microtask/macrotask turns, so poll rather than jump).
    for (let i = 0; i < 20; i++) await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(handler).not.toHaveBeenCalled()
    expect((await idbGet<QueueItem>('queue', 'a'))?.status).toBe('sending')

    await act(async () => { await vi.advanceTimersByTimeAsync(SENDING_LEASE_MS - 60_000) })
    for (let i = 0; i < 20; i++) await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()

    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000) })
    expect(handler).toHaveBeenCalledTimes(1)
  })
})
