// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { RETRY_DELAYS_MS } from '@/lib/ui/silent-refresh-retry'

// RosterRealtime refreshes silently through useSafeRefresh (h34). Realtime comes from Supabase, not the Next server: an event that lands while the app
// server is unreachable must not wait for ANOTHER event — the silent refresh is re-tried (5 s / 15 s / 30 s, `online`, tab visible).
const mocks = vi.hoisted(() => ({ refresh: vi.fn(), handler: null as null | ((payload: unknown) => void) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/supabase/client', () => {
  const channel = {
    on: (_evt: string, _filter: unknown, cb: (payload: unknown) => void) => { mocks.handler = cb; return channel },
    subscribe: () => channel,
  }
  return { createClient: () => ({ channel: () => channel, removeChannel: vi.fn() }) }
})

import RosterRealtime from '../RosterRealtime'

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.useFakeTimers(); mocks.refresh.mockClear(); mocks.handler = null; ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.useRealTimers(); vi.unstubAllGlobals() })

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
async function fire() {
  await act(async () => { mocks.handler?.({ new: { guard_id: 'g1' } }) })
  await advance(500)
}

describe('RosterRealtime retries a silent refresh that did not land', () => {
  it('refreshes after the debounce when the server answers', async () => {
    render(<RosterRealtime guardIds={['g1']} />)
    await fire()
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('an event for a guard outside the scope refreshes nothing', async () => {
    render(<RosterRealtime guardIds={['g1']} />)
    await act(async () => { mocks.handler?.({ new: { guard_id: 'other' } }) })
    await advance(60_000)
    expect(mocks.refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBe(0)
  })

  it('unreachable: no refresh at first, a retry after the first backoff lands it', async () => {
    ping.setReachable(false)
    render(<RosterRealtime guardIds={['g1']} />)
    await fire()
    expect(mocks.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await advance(RETRY_DELAYS_MS[0])
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('after the 5 s / 15 s / 30 s steps it repeats about every 60 s while the server is down (#2148), and `online` flushes at once', async () => {
    ping.setReachable(false)
    render(<RosterRealtime guardIds={['g1']} />)
    await fire()
    await advance(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + 5_000)
    const afterSteps = ping.pings()
    expect(afterSteps).toBe(1 + RETRY_DELAYS_MS.length)
    await advance(3 * 60_000)
    expect(ping.pings()).toBeGreaterThanOrEqual(afterSteps + 2) // still re-trying on the slow repeat
    expect(mocks.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('unmounting cancels the retry', async () => {
    ping.setReachable(false)
    const view = render(<RosterRealtime guardIds={['g1']} />)
    await fire()
    view.unmount()
    ping.setReachable(true)
    await advance(60_000)
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    expect(ping.pings()).toBe(1)
    expect(mocks.refresh).not.toHaveBeenCalled()
  })
})
