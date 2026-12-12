// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SafeRefreshResult } from '@/lib/ui/safe-refresh'
import { RETRY_DELAYS_MS, REPEAT_DELAY_MS, createSilentRefreshRetry } from './silent-refresh-retry'

let result: SafeRefreshResult
const refresh = vi.fn(async () => result)
beforeEach(() => { vi.useFakeTimers(); refresh.mockClear(); result = 'unreachable' })
afterEach(() => { vi.useRealTimers() })
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('createSilentRefreshRetry', () => {
  it('retries at 5 s / 15 s / 30 s and then repeats every 60 s while the tab is visible and online (#2148)', async () => {
    const r = createSilentRefreshRetry({ refresh })
    r.markStale(); r.flush(); await advance(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) { await advance(RETRY_DELAYS_MS[i]); expect(refresh).toHaveBeenCalledTimes(2 + i) }
    const spent = 1 + RETRY_DELAYS_MS.length
    for (let i = 1; i <= 5; i++) {
      await advance(REPEAT_DELAY_MS - 1); expect(refresh).toHaveBeenCalledTimes(spent + i - 1)
      await advance(1); expect(refresh).toHaveBeenCalledTimes(spent + i)
    }
    r.dispose()
    await advance(10 * 60_000)
    expect(refresh).toHaveBeenCalledTimes(spent + 5)
  })

  it('the slow repeat stops once a refresh lands', async () => {
    const onLanded = vi.fn()
    const r = createSilentRefreshRetry({ refresh, onLanded })
    r.markStale(); r.flush(); await advance(0)
    for (const d of RETRY_DELAYS_MS) await advance(d)
    await advance(REPEAT_DELAY_MS)
    const before = refresh.mock.calls.length
    result = 'refreshed'
    await advance(REPEAT_DELAY_MS)
    expect(refresh).toHaveBeenCalledTimes(before + 1)
    expect(onLanded).toHaveBeenCalledTimes(1)
    await advance(10 * 60_000)
    expect(refresh).toHaveBeenCalledTimes(before + 1)
    r.dispose()
  })

  it('the slow repeat pauses while the tab is hidden, resumes (fresh backoff) when it becomes visible', async () => {
    let state: DocumentVisibilityState = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state)
    const r = createSilentRefreshRetry({ refresh })
    r.markStale(); r.flush(); await advance(0)
    for (const d of RETRY_DELAYS_MS) await advance(d)
    const spent = refresh.mock.calls.length
    state = 'hidden'
    await advance(REPEAT_DELAY_MS)
    const afterHidden = refresh.mock.calls.length
    expect(afterHidden).toBe(spent) // the timer fired while hidden and did nothing
    await advance(10 * 60_000)
    expect(refresh).toHaveBeenCalledTimes(afterHidden)
    state = 'visible'
    document.dispatchEvent(new Event('visibilitychange')); await advance(0)
    expect(refresh).toHaveBeenCalledTimes(afterHidden + 1)
    r.dispose()
    vi.restoreAllMocks()
  })

  it('the slow repeat pauses while the browser is offline, resumes on the online event', async () => {
    let online = true
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
    const r = createSilentRefreshRetry({ refresh })
    r.markStale(); r.flush(); await advance(0)
    for (const d of RETRY_DELAYS_MS) await advance(d)
    const spent = refresh.mock.calls.length
    online = false
    await advance(10 * 60_000)
    expect(refresh).toHaveBeenCalledTimes(spent)
    online = true
    window.dispatchEvent(new Event('online')); await advance(0)
    expect(refresh).toHaveBeenCalledTimes(spent + 1)
    r.dispose()
    vi.restoreAllMocks()
  })

  it('a landed refresh clears the stale flag and calls onLanded once; online / visible then do nothing', async () => {
    const onLanded = vi.fn()
    const r = createSilentRefreshRetry({ refresh, onLanded })
    result = 'refreshed'
    r.markStale(); r.flush(); await advance(0)
    expect(onLanded).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); await advance(60_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    r.dispose()
  })

  it('does not retry or catch up while the caller is debouncing', async () => {
    let debouncing = true
    const r = createSilentRefreshRetry({ refresh, debouncing: () => debouncing })
    r.markStale(); r.flush(); await advance(0)
    await advance(60_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    debouncing = false
    window.dispatchEvent(new Event('online')); await advance(0)
    expect(refresh).toHaveBeenCalledTimes(2)
    r.dispose()
  })

  it('dispose cancels the timer and the listeners, and ignores a refresh still in flight', async () => {
    const r = createSilentRefreshRetry({ refresh })
    r.markStale(); r.flush(); await advance(0)
    r.dispose()
    window.dispatchEvent(new Event('online')); await advance(60_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('overlapping flushes share one in-flight refresh: one attempt consumed on unreachable, retry still scheduled', async () => {
    let settle: (v: SafeRefreshResult) => void = () => {}
    const deferred = vi.fn(() => new Promise<SafeRefreshResult>((resolve) => { settle = resolve }))
    const r = createSilentRefreshRetry({ refresh: deferred })
    r.markStale(); r.flush(); r.flush(); r.flush(); r.flush()
    expect(deferred).toHaveBeenCalledTimes(1)
    settle('unreachable'); await advance(0)
    expect(deferred).toHaveBeenCalledTimes(1)
    await advance(RETRY_DELAYS_MS[0] - 1)
    expect(deferred).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(deferred).toHaveBeenCalledTimes(2) // the 5 s retry still fired (the budget was not burnt by the overlapping flushes)
    settle('unreachable'); await advance(RETRY_DELAYS_MS[1])
    expect(deferred).toHaveBeenCalledTimes(3) // and the 15 s step follows
    r.dispose()
  })

  it('a flush that joins an in-flight refresh re-runs once after it lands, then settles', async () => {
    const onLanded = vi.fn()
    let settle: (v: SafeRefreshResult) => void = () => {}
    const deferred = vi.fn(() => new Promise<SafeRefreshResult>((resolve) => { settle = resolve }))
    const r = createSilentRefreshRetry({ refresh: deferred, onLanded })
    r.markStale(); r.flush(); r.flush(); r.flush()
    settle('refreshed'); await advance(0)
    expect(deferred).toHaveBeenCalledTimes(2)
    expect(onLanded).toHaveBeenCalledTimes(0)
    settle('refreshed'); await advance(0)
    expect(deferred).toHaveBeenCalledTimes(2)
    expect(onLanded).toHaveBeenCalledTimes(1)
    r.dispose()
  })

  it('an event marked mid-flight (debounced caller) keeps the page stale when the older refresh lands; its own flush still gets the 5 s retry', async () => {
    const onLanded = vi.fn()
    let debouncing = false
    let settle: (v: SafeRefreshResult) => void = () => {}
    const deferred = vi.fn(() => new Promise<SafeRefreshResult>((resolve) => { settle = resolve }))
    const r = createSilentRefreshRetry({ refresh: deferred, onLanded, debouncing: () => debouncing })
    r.markStale(); r.flush()
    expect(deferred).toHaveBeenCalledTimes(1)
    r.markStale(); debouncing = true // event 2 arrives mid-flight: only markStale(), its debounced flush comes later
    settle('refreshed'); await advance(0)
    expect(onLanded).not.toHaveBeenCalled() // the landing predates event 2
    expect(deferred).toHaveBeenCalledTimes(1) // no rerun: the debounced flush is the one that covers it
    debouncing = false; r.flush(); await advance(0) // the debounce fires
    expect(deferred).toHaveBeenCalledTimes(2)
    settle('unreachable'); await advance(0)
    await advance(RETRY_DELAYS_MS[0])
    expect(deferred).toHaveBeenCalledTimes(3) // stale was kept, so the 5 s retry fired
    settle('refreshed'); await advance(0)
    expect(onLanded).toHaveBeenCalledTimes(1) // and a landing with no newer event settles
    window.dispatchEvent(new Event('online')); await advance(60_000)
    expect(deferred).toHaveBeenCalledTimes(3)
    r.dispose()
  })
})
