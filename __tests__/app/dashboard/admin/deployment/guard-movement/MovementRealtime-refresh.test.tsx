// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

// MovementRealtime refreshes silently through useSafeRefresh (h34): an unreachable server must not
// hard-reload the page, and must not claim "The queue has been refreshed." (the new-pending count stays
// owed to the next flush).

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  handler: null as null | ((payload: unknown) => void),
  info: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }))
vi.mock('sonner', () => ({ toast: { info: mocks.info, error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/supabase/client', () => {
  const channel = {
    on: (_evt: string, _filter: unknown, cb: (payload: unknown) => void) => { mocks.handler = cb; return channel },
    subscribe: () => channel,
  }
  return { createClient: () => ({ channel: () => channel, removeChannel: vi.fn() }) }
})

import MovementRealtime, { RETRY_DELAYS_MS, REPEAT_DELAY_MS } from '@/app/dashboard/admin/deployment/guard-movement/MovementRealtime'

const pendingInsert = { eventType: 'INSERT', new: { review_status: 'pending' } }
let ping: ReturnType<typeof stubPing>

beforeEach(() => {
  vi.useFakeTimers()
  mocks.refresh.mockClear()
  mocks.info.mockClear()
  mocks.handler = null
  ping = stubPing()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function fireAndFlush() {
  await act(async () => { mocks.handler?.(pendingInsert) })
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
}

describe('MovementRealtime safe refresh', () => {
  it('refreshes after the debounce and toasts the new pending movement when the server answers', async () => {
    render(<MovementRealtime notifyNewPending />)
    await fireAndFlush()
    expect(ping.pings()).toBe(1)
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(mocks.info).toHaveBeenCalledTimes(1)
  })

  it('unreachable server: no router.refresh, no "queue has been refreshed" toast, count kept for the next flush', async () => {
    ping.setReachable(false)
    render(<MovementRealtime notifyNewPending />)
    await fireAndFlush()
    expect(ping.pings()).toBe(1)
    expect(mocks.refresh).not.toHaveBeenCalled()
    expect(mocks.info).not.toHaveBeenCalled()

    // The server is back: the next event refreshes and the earlier pending arrival is still counted.
    ping.setReachable(true)
    await fireAndFlush()
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(mocks.info).toHaveBeenCalledWith('2 new pending movements filed', expect.anything())
  })
})

// Issue 2100: realtime comes from Supabase, not the Next server, so an event can land while the app server is briefly unreachable. The silent
// refresh then owes the page a repaint; it must be re-tried (bounded backoff, `online`, tab visible), not wait for another movement to be filed.
describe('MovementRealtime retries a refresh that did not land', () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  it('re-tries after the first backoff and, once the server answers, refreshes and toasts the pending movement', async () => {
    ping.setReachable(false)
    render(<MovementRealtime notifyNewPending />)
    await fireAndFlush()
    expect(mocks.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await advance(RETRY_DELAYS_MS[0])
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(mocks.info).toHaveBeenCalledWith('New pending movement filed', expect.anything())
  })

  it('backs off 5 s / 15 s / 30 s and then repeats every 60 s while the tab is visible and online (#2148)', async () => {
    ping.setReachable(false)
    render(<MovementRealtime />)
    await fireAndFlush()
    expect(ping.pings()).toBe(1)
    await advance(RETRY_DELAYS_MS[0]); expect(ping.pings()).toBe(2)
    await advance(RETRY_DELAYS_MS[1]); expect(ping.pings()).toBe(3)
    await advance(RETRY_DELAYS_MS[2]); expect(ping.pings()).toBe(4)
    await advance(REPEAT_DELAY_MS - 1_000); expect(ping.pings()).toBe(4) // (the debounce and act steps put the timers a few hundred ms ahead of the clock)
    await advance(1_000); expect(ping.pings()).toBe(5)
    await advance(REPEAT_DELAY_MS); expect(ping.pings()).toBe(6)
    expect(mocks.refresh).not.toHaveBeenCalled()
    // The server is back: the next repeat lands the refresh, and the repeats stop.
    ping.setReachable(true)
    await advance(REPEAT_DELAY_MS)
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    await advance(5 * 60_000)
    expect(ping.pings()).toBe(7)
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('does not repeat while the tab is hidden or the browser offline', async () => {
    ping.setReachable(false)
    render(<MovementRealtime />)
    await fireAndFlush()
    for (const d of RETRY_DELAYS_MS) await advance(d)
    expect(ping.pings()).toBe(4)
    let online = true
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
    online = false
    await advance(10 * 60_000)
    expect(ping.pings()).toBe(4)
    online = true
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    expect(ping.pings()).toBe(5) // online catches up once (the probe runs even hidden), but the timer then does not repeat while hidden
    await advance(10 * 60_000)
    expect(ping.pings()).toBe(5)
    vi.restoreAllMocks()
  })

  it('the browser coming back online flushes at once, even after the backoff is spent', async () => {
    ping.setReachable(false)
    render(<MovementRealtime notifyNewPending />)
    await fireAndFlush()
    await advance(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + 1000)
    expect(mocks.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(mocks.info).toHaveBeenCalledTimes(1)
  })

  it('the tab becoming visible flushes at once', async () => {
    ping.setReachable(false)
    render(<MovementRealtime />)
    await fireAndFlush()
    ping.setReachable(true)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0) })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('a refresh that landed owes nothing: no retry, and `online` / visible do not refresh again', async () => {
    render(<MovementRealtime />)
    await fireAndFlush()
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    await advance(60_000)
    await act(async () => { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0) })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(ping.pings()).toBe(1)
  })

  it('unmounting cancels the pending retry and the listeners', async () => {
    ping.setReachable(false)
    const view = render(<MovementRealtime />)
    await fireAndFlush()
    view.unmount()
    ping.setReachable(true)
    await advance(60_000)
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    expect(ping.pings()).toBe(1)
    expect(mocks.refresh).not.toHaveBeenCalled()
  })
})
