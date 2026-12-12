/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { idbClear, idbGet, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import type { QueueItem } from '@/lib/offline/queue'
import { _resetRunQueueMemoryForTests } from '@/lib/offline/run-queue'
import { registerQueueHandler, _clearHandlersForTests } from '@/lib/offline/queue-handlers'

// R3-F1: Retry on row 1, then Retry on row 2 while row 1 is still sending. The second drain is
// skipped (one drain per tab); its re-check must not be cancelled by the first drain finishing,
// and row 2 must go out without an online event or a reload.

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

const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => { await vi.advanceTimersByTimeAsync(10) }) }

function row(over: Partial<QueueItem> & { id: string }): QueueItem {
  return {
    formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${over.id}`, kind: 'formdata', payload: [['a', 'b']],
    doneUrls: [], pendingPhotos: [], label: 'L', v: 1, status: 'pending', attempts: 1, savedAt: Date.now() - 120_000,
    lastAttemptAt: 0, ...over,
  }
}

describe('QueueRunner: Retry tapped while a drain is sending (R3-F1)', () => {
  it('row 2 is sent without an online event, and nothing keeps polling afterwards', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const sent: string[] = []
    registerQueueHandler('f1', async (i) => {
      sent.push(i.id)
      if (i.id === 'r1') await gate
      return { ok: true as const }
    })
    await idbPut('queue', row({ id: 'r1', status: 'pending' }))
    render(<QueueRunner />)
    await settle()
    expect(sent).toEqual(['r1']) // D1 is sending row 1

    // Retry on row 2 (what QueueFailedList does): retryFailed -> pending, then the retry event.
    await idbPut('queue', row({ id: 'r2', status: 'pending' }))
    window.dispatchEvent(new Event(QUEUE_RETRY_EVENT))
    await settle()
    expect(sent).toEqual(['r1']) // skipped: one drain per tab

    release() // D1 finishes
    await settle()
    for (let i = 0; i < 4; i++) await act(async () => { await vi.advanceTimersByTimeAsync(30_000) }) // no online event
    await settle()
    expect(sent).toEqual(['r1', 'r2'])
    expect(await idbGet<QueueItem>('queue', 'r2')).toBeUndefined()

    const done = sent.length
    for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(sent.length).toBe(done) // the loop ends
  })
})
