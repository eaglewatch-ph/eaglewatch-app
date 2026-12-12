// components/admin/__tests__/TapToRefreshBanner.stale.test.tsx
//
// The "couldn't refresh" state for the two tap-to-refresh surfaces. Sibling of
// SectionTileGrid.test.tsx, which covers the same muted + ⌚ + tooltip
// treatment for stale Launchpad count subtitles.
//
// The case that motivates the zero-count half: `foldSignal` treats a failed
// read as "unchanged", so a dead poller does NOT freeze at a wrong number — it
// sits at 0 and the pill never appears at all, which looks exactly like a
// confident "nothing new". Silence is the bug here.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { TapToRefreshBanner } from '../TapToRefreshBanner'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  cleanup()
  refresh.mockClear()
  vi.mocked(toast.error).mockClear()
  ping = stubPing()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
})

const surfaces = [
  { name: 'TapToRefreshBanner', Pill: TapToRefreshBanner },
  { name: 'CardRefreshPill', Pill: CardRefreshPill },
] as const

describe.each(surfaces)('<$name> stale state', ({ Pill }) => {
  it('renders nothing at all when healthy with no new rows', () => {
    const { container } = render(<Pill newCount={0} onRefreshed={vi.fn()} noun="case" />)
    expect(container.querySelector('button')).toBeNull()
  })

  it('shows the normal indigo pill when healthy with new rows', () => {
    render(<Pill newCount={3} onRefreshed={vi.fn()} noun="case" />)
    const btn = screen.getByRole('button')
    expect(btn.className).toContain('bg-indigo-600')
    expect(btn.className).not.toContain('bg-slate-100')
    expect(btn.textContent).not.toContain('⌚')
    expect(btn.getAttribute('title')).toBeNull()
  })

  it('mutes the pill and prepends ⌚ when stale with new rows', () => {
    render(<Pill newCount={3} onRefreshed={vi.fn()} noun="case" stale />)
    const btn = screen.getByRole('button')
    expect(btn.className).toContain('bg-slate-100')
    expect(btn.className).not.toContain('bg-indigo-600')
    expect(btn.textContent).toContain('⌚')
    expect(btn.getAttribute('title')).toMatch(/couldn't check/i)
  })

  it('says the count is a floor, not a fact, in the accessible name', () => {
    render(<Pill newCount={3} onRefreshed={vi.fn()} noun="case" stale />)
    // "3 new cases" would assert a number we no longer know to be true.
    expect(screen.getByRole('button').getAttribute('aria-label')).toMatch(/at least 3/i)
  })

  it('still shows the count itself so the pill stays actionable', () => {
    render(<Pill newCount={3} onRefreshed={vi.fn()} noun="case" stale />)
    expect(screen.getByRole('button').textContent).toContain('3 new cases')
  })

  it('breaks the silence when stale with NO new rows — the deploy case', () => {
    render(<Pill newCount={0} onRefreshed={vi.fn()} noun="case" stale />)
    const btn = screen.getByRole('button')
    expect(btn.textContent).toContain('⌚')
    expect(btn.textContent).toMatch(/can’t check for new items/i)
    expect(btn.className).toContain('text-slate-400')
  })

  it('keeps the zero-state copy free of the naive plural', () => {
    // The count copy does `${noun}s`, which turns "inquiry" into "inquirys".
    // The zero-state has no count to justify that risk, so it stays generic.
    render(<Pill newCount={0} onRefreshed={vi.fn()} noun="inquiry" stale />)
    expect(screen.getByRole('button').textContent).not.toContain('inquirys')
  })

  it('stays tappable in every stale state so the user has a way out', () => {
    for (const n of [0, 3]) {
      cleanup()
      render(<Pill newCount={n} onRefreshed={vi.fn()} noun="case" stale />)
      expect(screen.getByRole('button')).toBeEnabled()
    }
  })

  it('leaves the aria-live region mounted so the change is announced', () => {
    const { container } = render(<Pill newCount={0} onRefreshed={vi.fn()} noun="case" />)
    expect(container.querySelector('[aria-live="polite"]')).not.toBeNull()
  })

  it('tap: probes, refreshes once, then resets the signal (onRefreshed)', async () => {
    const onRefreshed = vi.fn()
    render(<Pill newCount={3} onRefreshed={onRefreshed} noun="case" />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onRefreshed).toHaveBeenCalledTimes(1)
    expect(ping.pings()).toBe(1)
  })

  it('tap with the server unreachable: no refresh, connection toast shown, the pill stays and the signal is not reset', async () => {
    ping.setReachable(false)
    const onRefreshed = vi.fn()
    render(<Pill newCount={3} onRefreshed={onRefreshed} noun="case" />)
    fireEvent.click(screen.getByRole('button'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onRefreshed).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('button')).toBeEnabled())
  })
})
