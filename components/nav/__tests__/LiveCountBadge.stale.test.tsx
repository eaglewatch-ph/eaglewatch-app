// components/nav/__tests__/LiveCountBadge.stale.test.tsx
//
// The badge's "couldn't refresh" state. `newWebsiteLeads` is the source used
// throughout because it has no realtime feed behind it, so it takes the
// startBackoffPoll branch — the one that regressed in Sentry EWIAPP-D, where
// the count silently froze at its last value and nothing was ever shown.
// (The refresh is now `fetch('/api/nav/count')`; a non-2xx or a network error is
// the failure these tests drive.)

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { LiveCountBadge } from '../LiveCountBadge'
import { POLL_BASE_MS } from '@/lib/ui/poll-health'

// The mock keeps the old per-call vocabulary: resolve(n) = 200 {count: n}, reject(e) = a network error.
const refreshNavCount = vi.fn()
const fetchMock = vi.fn(async () => {
  const n = await refreshNavCount()
  return { ok: true, status: 200, json: async () => ({ count: n }) } as unknown as Response
})

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    throw new Error('newWebsiteLeads must not touch realtime')
  },
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({
  captureExceptionLazy: vi.fn().mockResolvedValue(undefined),
}))

/**
 * Advance to exactly the next scheduled attempt.
 *
 * `mult` must match the loop's current delay — 1 while healthy, then 2, 4, 8…
 * per consecutive failure. Stepping precisely (rather than advancing a
 * generous window) is what makes "the SECOND failure is the one that flips it"
 * an actual assertion: overshooting fires several attempts per call and the
 * failure counts stop meaning anything.
 */
async function step(mult: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(POLL_BASE_MS * mult)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  refreshNavCount.mockReset()
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('<LiveCountBadge> stale state', () => {
  it('renders a normal red badge while refreshing works', async () => {
    refreshNavCount.mockResolvedValue(7)
    render(<LiveCountBadge initialCount={5} source="newWebsiteLeads" noun="out" />)
    await step(1)

    const badge = screen.getByLabelText('7 out')
    expect(badge.className).toContain('bg-red-600')
    expect(badge.textContent).toBe('7')
    expect(badge.getAttribute('title')).toBeNull()
  })

  it('greys out with a ⌚ once refreshing has failed twice', async () => {
    refreshNavCount.mockResolvedValueOnce(7).mockRejectedValue(new Error('stale action id'))
    render(<LiveCountBadge initialCount={5} source="newWebsiteLeads" noun="out" />)

    await step(1) // success
    expect(screen.getByLabelText('7 out').className).toContain('bg-red-600')

    await step(1) // failure 1 — one blip is not an outage
    expect(screen.getByLabelText('7 out').className).toContain('bg-red-600')

    await step(2) // failure 2 — now admit it
    const badge = screen.getByLabelText(/7 out — may be out of date/)
    expect(badge.className).toContain('bg-slate-100')
    expect(badge.className).not.toContain('bg-red-600')
    expect(badge.textContent).toContain('⌚')
    expect(badge.getAttribute('title')).toMatch(/couldn't refresh/i)
  })

  it('keeps showing the last known number rather than blanking', async () => {
    refreshNavCount.mockResolvedValueOnce(7).mockRejectedValue(new Error('boom'))
    render(<LiveCountBadge initialCount={5} source="newWebsiteLeads" noun="out" />)
    await step(1)
    await step(1)
    await step(2)
    // The number is still the most useful thing we have — it is labelled as
    // possibly-old, not thrown away.
    expect(screen.getByLabelText(/7 out/).textContent).toContain('7')
  })

  it('returns to the live styling as soon as a poll succeeds again', async () => {
    refreshNavCount
      .mockResolvedValueOnce(7)
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(9)
    render(<LiveCountBadge initialCount={5} source="newWebsiteLeads" noun="out" />)

    await step(1) // success
    await step(1) // failure 1
    await step(2) // failure 2 → stale
    expect(screen.getByLabelText(/may be out of date/)).toBeInTheDocument()

    await step(4) // success → recovered
    const badge = screen.getByLabelText('9 out')
    expect(badge.className).toContain('bg-red-600')
    expect(badge.textContent).toBe('9')
    expect(badge.getAttribute('title')).toBeNull()
  })

  it('mutes a gray-tone badge too — trustworthiness outranks severity', async () => {
    refreshNavCount.mockResolvedValueOnce(7).mockRejectedValue(new Error('boom'))
    render(<LiveCountBadge initialCount={5} source="newWebsiteLeads" noun="out" tone="gray" />)
    await step(1)
    await step(1)
    await step(2)

    const badge = screen.getByLabelText(/may be out of date/)
    expect(badge.className).toContain('bg-slate-100')
    expect(badge.className).not.toContain('bg-gray-200')
  })

  it('stays hidden at 0 even when stale', async () => {
    refreshNavCount.mockResolvedValueOnce(0).mockRejectedValue(new Error('boom'))
    const { container } = render(<LiveCountBadge initialCount={0} source="newWebsiteLeads" noun="out" />)
    await step(1)
    await step(1)
    await step(2)
    // A nav row of "can't refresh" pills after every deploy would be worse
    // than the silence; the zero-state admission lives on the tap-to-refresh
    // surfaces, which own a persistent slot for it.
    expect(container.querySelector('span')).toBeNull()
  })
})
