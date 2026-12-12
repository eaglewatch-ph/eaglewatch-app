/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { idbClear, idbGet, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import { retryFailed, type QueueItem } from '@/lib/offline/queue'
import { _resetRunQueueMemoryForTests } from '@/lib/offline/run-queue'
import { registerQueueHandler, _clearHandlersForTests } from '@/lib/offline/queue-handlers'

// R4-B1 / R4-F1 under the single scheduling rule (retry on schedule): rows this drain already touched
// (Retry after a permanent failure; a transient failure whose backoff has passed) are picked up by the
// look the drain schedules (at most 1 s later), and the skipped caller's timer is never cleared to nothing
// while a row still waits.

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
// Long spans are walked in 10 s steps: each re-check's drain needs real IndexedDB turns between timers.
const advance = async (ms: number) => {
  for (let left = ms; left > 0; left -= 10_000) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(10_000, left)) })
    await settle()
  }
}

function row(id: string, age: number): QueueItem {
  return {
    id, formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${id}`, kind: 'formdata', payload: [['a', 'b']],
    doneUrls: [], pendingPhotos: [], label: 'L', v: 1, status: 'pending', attempts: 0, savedAt: Date.now() - age,
  }
}

function setup(aResult: (n: number) => { ok: boolean; error?: string; transient?: boolean }) {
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

describe('QueueRunner: rows the drain already touched are served by the scheduled look', () => {
  it('R4-B1: Retry on a row that just failed for good, while another row sends, sends it without any further trigger', async () => {
    const { release, calls } = setup((n) => (n === 1 ? { ok: false, error: 'nope', transient: false } : { ok: true }))
    await idbPut('queue', row('a', 60_000))
    await idbPut('queue', row('b', 50_000))
    render(<QueueRunner />)
    await settle()
    expect(calls).toEqual(['a', 'b'])
    expect((await idbGet<QueueItem>('queue', 'a'))?.status).toBe('failed')

    expect(await retryFailed('a')).toBe('applied') // QueueFailedList's Retry
    window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)) // skipped: b is still sending
    await settle()
    release()
    await settle()
    await advance(60_000)
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('R4-F1: a row that failed transiently, an online event mid-drain, backoff passed -> sent by the scheduled look', async () => {
    const { release, calls } = setup((n) => (n === 1 ? { ok: false, error: 'offline', transient: true } : { ok: true }))
    await idbPut('queue', row('a', 60_000))
    await idbPut('queue', row('b', 50_000))
    render(<QueueRunner />)
    await settle()
    expect(calls).toEqual(['a', 'b'])
    window.dispatchEvent(new Event('online')) // skipped
    await settle()
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) }) // a's 4 s backoff passes while b is still sending
    release()
    await settle()
    expect(calls).toEqual(['a', 'b']) // a is eligible when the drain ends: the look is scheduled 1 s out, not run in-line
    await advance(1_500)
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
  })

  it('R4-F1: backoff NOT yet passed when b finishes -> the skipped caller\'s timer is kept and sends a when due', async () => {
    const { release, calls } = setup((n) => (n === 1 ? { ok: false, error: 'offline', transient: true } : { ok: true }))
    await idbPut('queue', row('a', 60_000))
    await idbPut('queue', row('b', 50_000))
    render(<QueueRunner />)
    await settle()
    window.dispatchEvent(new Event('online'))
    await settle()
    release() // a is still inside its 4 s backoff: the drain skips it
    await settle()
    expect(calls).toEqual(['a', 'b'])
    expect((await idbGet<QueueItem>('queue', 'a'))?.status).toBe('pending')
    expect(vi.getTimerCount()).toBeGreaterThan(0) // not cleared to nothing while a waits
    await advance(40_000)
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await idbGet<QueueItem>('queue', 'a')).toBeUndefined()
  })
})
