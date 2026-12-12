/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'

// #1879: runQueueOnce results can arrive out of order (a skipped call returns before the drain it was skipped
// for). A result from an OLDER call may only move the one timer EARLIER; it never clears or postpones what a newer
// call scheduled. Calls are driven by hand (deferred promises) so the arrival order is exact.

type Result = { ran: boolean; recheckAt: number | null }
const calls = vi.hoisted(() => ({ list: [] as Array<(r: Result) => void> }))
vi.mock('@/lib/offline/run-queue', () => ({
  runQueueOnce: vi.fn(() => new Promise<Result>((resolve) => { calls.list.push(resolve) })),
}))
vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/local-session')>()),
  localSessionUser: () => ({ kind: 'user' as const, id: 'u1' }),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: async () => {} }))

import QueueRunner from '../QueueRunner'

beforeEach(() => {
  calls.list.length = 0
  vi.stubGlobal('navigator', { onLine: true })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }); await settle() }
const retry = async () => { window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)); await settle() }
const finish = async (n: number, recheckAt: number | null, ran = true) => { calls.list[n]({ ran, recheckAt }); await settle() }

describe('QueueRunner: results that arrive out of order (#1879)', () => {
  it('R6-F3: the skipped call\'s real re-check is applied first, then the older drain\'s null arrives: the timer stays', async () => {
    render(<QueueRunner />)
    await settle()
    await retry() // call 1 is the drain, call 2 the skipped one
    expect(calls.list.length).toBe(2)
    await finish(1, Date.now() + 30_000, false)
    expect(vi.getTimerCount()).toBe(1)
    await finish(0, null) // the older drain read its rows before the Retry made one pending
    expect(vi.getTimerCount()).toBe(1)
    await advance(30_000)
    expect(calls.list.length).toBe(3) // the schedule held
  })

  it('Retry during a drain keeps its schedule: an older, later result does not postpone it', async () => {
    render(<QueueRunner />)
    await settle()
    await retry()
    await finish(1, Date.now() + 10_000, false)
    await finish(0, Date.now() + 120_000)
    await advance(10_000)
    expect(calls.list.length).toBe(3) // fired at the newer call's time, not the older call's
  })

  it('a newer result still replaces the timer, and a newer null clears it', async () => {
    render(<QueueRunner />)
    await settle()
    await retry()
    await finish(0, Date.now() + 60_000) // older first
    expect(vi.getTimerCount()).toBe(1)
    await finish(1, null, false) // newer, last: nothing is waiting
    expect(vi.getTimerCount()).toBe(0)
    await advance(120_000)
    expect(calls.list.length).toBe(2)
  })

  it('an older result that is sooner moves the timer earlier: exactly one extra drain, not a loop', async () => {
    render(<QueueRunner />)
    await settle()
    await retry()
    await finish(1, Date.now() + 30_000, false)
    await finish(0, Date.now() + 5_000) // older, but sooner
    await advance(5_000)
    expect(calls.list.length).toBe(3) // the extra drain
    await finish(2, null) // it finds nothing more to do
    await advance(10 * 60_000)
    expect(calls.list.length).toBe(3) // and the later (30 s) timer is gone: one extra drain, no loop
    expect(vi.getTimerCount()).toBe(0)
  })
})
