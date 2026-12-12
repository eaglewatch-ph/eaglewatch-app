import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor, act, cleanup } from '@testing-library/react'

// The inbox's decision table for the `navigating` flag of a bell event, driven through a captured subscriber so no
// BroadcastChannel is involved. The wiring through the REAL emitter is pinned in InboxList-bell-real-emitter.test.tsx.
const { refresh, captured } = vi.hoisted(() => ({
  refresh: vi.fn(), captured: { cb: null as null | ((i: { remote: boolean; navigating: boolean }) => void) },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ markNotificationRead: vi.fn(), markNotificationDismissed: vi.fn() }))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
vi.mock('@/lib/notifications/supervisor-bell-events', () => ({
  emitSupervisorBellChange: vi.fn(),
  subscribeSupervisorBellChange: (cb: typeof captured.cb) => { captured.cb = cb; return () => { captured.cb = null } },
}))
import { InboxList } from '../InboxList'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
let ping: ReturnType<typeof stubPing>
beforeEach(() => { refresh.mockReset(); captured.cb = null; ping = stubPing() })
afterEach(() => { delete (document as unknown as Record<string, unknown>).visibilityState; cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
const fire = (i: { remote: boolean; navigating: boolean }) => act(async () => { captured.cb!(i) })
function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('InboxList reads the navigating flag of a bell event', () => {
  it('same tab + navigating: the push renders the destination, no inbox refresh', async () => {
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: false, navigating: true }); await flush()
    expect(refresh).not.toHaveBeenCalled()
  })
  it('same tab, not navigating (ctrl-click): refresh x1', async () => {
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: false, navigating: false })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it('a background repaint with the server unreachable is silent: no refresh, no hard reload', async () => {
    ping.setReachable(false)
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: true, navigating: false }); await flush()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBeGreaterThan(0)
  })
  it('another tab ignores the flag: remote + navigating still refreshes', async () => {
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: true, navigating: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('a same-tab navigating event while hidden is not remembered as a miss (becoming visible refreshes nothing)', async () => {
    render(<InboxList items={[]} nowMs={0} />)
    await act(async () => { setVisibility('hidden') })
    await fire({ remote: false, navigating: true })
    await act(async () => { setVisibility('visible') }); await flush()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// The bell repaint is silent: one that comes back unreachable is re-tried (5 s / 15 s / 30 s, `online`, tab visible), not dropped until the next bell event.
describe('InboxList retries a silent bell repaint that did not land', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  it('unreachable: no refresh, then the first backoff lands it once the server is back', async () => {
    ping.setReachable(false)
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: true, navigating: false })
    await advance(100)
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await advance(5_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('after the 5 s / 15 s / 30 s steps it repeats about every 60 s while the server is down (#2148), and `online` flushes at once', async () => {
    ping.setReachable(false)
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: true, navigating: false })
    await advance(5_000 + 15_000 + 30_000 + 5_000)
    expect(ping.pings()).toBe(4)
    await advance(3 * 60_000)
    expect(ping.pings()).toBeGreaterThanOrEqual(6) // still re-trying on the slow repeat
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a refresh that landed owes nothing: `online` does not refresh again', async () => {
    render(<InboxList items={[]} nowMs={0} />)
    await fire({ remote: true, navigating: false })
    await advance(100)
    expect(refresh).toHaveBeenCalledTimes(1)
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    await advance(60_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
