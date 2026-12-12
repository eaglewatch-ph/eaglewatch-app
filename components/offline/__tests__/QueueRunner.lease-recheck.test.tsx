/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

// A row still in 'sending' with a fresh lease is skipped by the drain. Nothing
// else would look at it again this session, so the runner drains once more
// when that lease runs out (runQueueOnce reports when).

const res = (recheckAt: number | null, ran = true) => ({ ran, recheckAt })
const runQueueOnce = vi.fn(async (_deps: object) => res(null))
vi.mock('@/lib/offline/run-queue', () => ({ runQueueOnce: (d: object) => runQueueOnce(d) }))
vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/local-session')>()),
  localSessionUser: () => ({ kind: 'user' as const, id: 'u1' }),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: async () => {} }))

import QueueRunner from '../QueueRunner'

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  runQueueOnce.mockReset()
  runQueueOnce.mockResolvedValue(res(null))
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('QueueRunner lease re-check', () => {
  it('drains again when the skipped row\'s lease runs out', async () => {
    runQueueOnce.mockResolvedValueOnce(res(Date.now() + 60_000)).mockResolvedValue(res(null))
    render(<QueueRunner />)
    await flush()
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
    // nothing left to wait for: no third drain
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
  })

  it('keeps one pending timer: a newer drain replaces the earlier schedule', async () => {
    runQueueOnce.mockResolvedValueOnce(res(Date.now() + 60_000)).mockResolvedValueOnce(res(Date.now() + 120_000)).mockResolvedValue(res(null))
    render(<QueueRunner />)
    await flush()
    window.dispatchEvent(new Event('online')) // second drain, reschedules to +120s
    await flush()
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(2) // the +60s timer was cleared
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(3)
  })

  it('clears the timer on unmount', async () => {
    runQueueOnce.mockResolvedValueOnce(res(Date.now() + 60_000))
    const { unmount } = render(<QueueRunner />)
    await flush()
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
  })
})

describe('QueueRunner lease re-check: skipped drains (R2-F1)', () => {
  it('a skipped drain\'s result replaces the timer instead of clearing it', async () => {
    runQueueOnce
      .mockResolvedValueOnce(res(Date.now() + 60_000))
      .mockResolvedValueOnce(res(Date.now() + 30_000, false)) // online event; another tab holds the lock
      .mockResolvedValue(res(null))
    render(<QueueRunner />)
    await flush()
    window.dispatchEvent(new Event('online'))
    await flush()
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(3) // re-checked after the skipped drain's own schedule
  })

  it('a skipped drain with nothing to wait for clears the timer (a fresh read says nothing is left)', async () => {
    runQueueOnce
      .mockResolvedValueOnce(res(Date.now() + 60_000))
      .mockResolvedValueOnce(res(null, false))
      .mockResolvedValue(res(null))
    render(<QueueRunner />)
    await flush()
    window.dispatchEvent(new Event('online'))
    await flush()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
  })
})
