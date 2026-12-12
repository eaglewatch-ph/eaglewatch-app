// @vitest-environment jsdom
// h34 (#2109 sweep): after Recalculate deviations returns, the bar repaints through useSafeRefresh, never a bare router.refresh():
// ok -> one refresh through the ping probe; ok with the server unreachable -> no router.refresh; a returned error -> its toast, and a refresh
// only when an earlier rejected attempt left one owed.
import { startTransition } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

const h = vi.hoisted(() => ({ refresh: vi.fn(), recalc: vi.fn(), refreshOpts: vi.fn() }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
// Real hook, but records the options of every refresh it is asked for (the transition hand-off is otherwise invisible: React entangles async
// transitions, so a mocked router.refresh cannot tell a refresh run inside the bar's transition from one run beside it).
vi.mock('@/lib/ui/safe-refresh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui/safe-refresh')>()
  return {
    ...actual,
    useSafeRefresh: () => {
      const refresh = actual.useSafeRefresh()
      return (opts?: Parameters<typeof refresh>[0]) => { h.refreshOpts(opts); return refresh(opts) }
    },
  }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../duty-gaps-actions', () => ({ recalcDeviations: (...a: unknown[]) => h.recalc(...a) }))

import FilterBar from '../FilterBar'

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.recalc.mockReset(); vi.clearAllMocks()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function recalculate() {
  render(
    <FilterBar
      detachmentOptions={[{ id: 'd1', name: 'Site One' }]} canRecalc
      currentDetachment="d1" currentSa={null} currentFrom="2026-10-01" currentTo="2026-10-07" today="2026-10-09"
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: /Recalculate deviations/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Recalculate' }))
}

describe('manpower-deviation FilterBar recalculate', () => {
  it('ok: refreshes once through the probe', async () => {
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('hands the bar\'s own transition to the safe refresh, so the spinner spans the refreshed render', async () => {
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    await expectRefreshed(h.refresh, 1)
    expect(h.refreshOpts).toHaveBeenCalledTimes(1)
    expect(h.refreshOpts).toHaveBeenCalledWith(expect.objectContaining({ startTransition: expect.any(Function) }))
  })

  it('shows the Loading spinner while the safe refresh runs and clears it afterwards', async () => {
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    expect(await screen.findByLabelText('Loading')).toBeTruthy() // the probe is held: the repaint is pending
    expect(h.refresh).not.toHaveBeenCalled()
    await act(async () => { answerPing() })
    await expectRefreshed(h.refresh, 1)
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull())
  })

  it('keeps the spinner through the refreshed render, not just the probe (router.refresh resolves before its render commits)', async () => {
    // Like the real router: refresh() starts its own transition that stays open until the new render commits (here: until the gate opens).
    let commit!: () => void
    const committed = new Promise<void>((resolve) => { commit = resolve })
    h.refresh.mockImplementation(() => { startTransition(async () => { await committed }) })
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    await expectRefreshed(h.refresh, 1) // the refresh has been issued and safeRefresh() has resolved...
    await settleProbes()
    expect(screen.getByLabelText('Loading')).toBeTruthy() // ...but the page has not repainted yet: still dimmed with the spinner
    await act(async () => { commit() })
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull())
  })

  it('clears the spinner too when the server is unreachable (nothing was refreshed)', async () => {
    ping.setReachable(false)
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull())
  })

  // The bar is "busy" (dimmed, aria-busy, Loading spinner) from the confirm click, not only once the action has returned.
  const bar = () => screen.getByText('Period:').closest('[aria-busy]') as HTMLElement | null
  const dimmed = () => bar()?.getAttribute('aria-busy') === 'true' && bar()!.className.includes('opacity-60')
  const idle = () => bar() === null || (bar()!.getAttribute('aria-busy') !== 'true' && !bar()!.className.includes('opacity-60'))

  it('dims the bar (aria-busy) while the recalc action is still pending, before it returns', async () => {
    h.recalc.mockImplementation(() => new Promise(() => {})) // never settles: the action phase
    await recalculate()
    await waitFor(() => expect(h.recalc).toHaveBeenCalledTimes(1))
    expect(dimmed()).toBe(true)
    expect(screen.getByLabelText('Loading')).toBeTruthy()
    expect(ping.pings()).toBe(0) // still in the action, no refresh probe yet
  })

  it('stays dimmed from the action through the safe refresh and clears afterwards', async () => {
    let finish!: (v: unknown) => void
    h.recalc.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) }))
    await recalculate()
    await waitFor(() => expect(h.recalc).toHaveBeenCalledTimes(1))
    expect(dimmed()).toBe(true) // action phase
    await act(async () => { finish({ counts: { dtr: 1, ext: 0, und: 0 } }) })
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    expect(dimmed()).toBe(true) // action returned, probe held: no undimmed gap
    await act(async () => { answerPing() })
    await expectRefreshed(h.refresh, 1)
    await waitFor(() => expect(idle()).toBe(true))
  })

  it('un-dims when the action fails, with the fixed retry text', async () => {
    let fail!: (e: unknown) => void
    h.recalc.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
    await recalculate()
    await waitFor(() => expect(h.recalc).toHaveBeenCalledTimes(1))
    expect(dimmed()).toBe(true)
    await act(async () => { fail(new Error('boom: internal detail')) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(String(toast.error.mock.calls[0][0])).not.toContain('boom')
    await waitFor(() => expect(idle()).toBe(true))
  })

  it('a rejected action stays dimmed through its recovery refresh, then clears', async () => {
    let fail!: (e: unknown) => void
    h.recalc.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) }))
    await recalculate()
    await waitFor(() => expect(h.recalc).toHaveBeenCalledTimes(1))
    await act(async () => { fail(new Error('boom: internal detail')) })
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    expect(dimmed()).toBe(true) // the recovery probe is held: not un-dimmed yet
    await act(async () => { answerPing() })
    await expectRefreshed(h.refresh, 1)
    await waitFor(() => expect(idle()).toBe(true))
  })

  it('un-dims when the action returns an error', async () => {
    h.recalc.mockResolvedValue({ error: 'Admin role required.' })
    await recalculate()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Admin role required.'))
    await waitFor(() => expect(idle()).toBe(true))
  })

  it('un-dims when the refresh finds the server unreachable', async () => {
    ping.setReachable(false)
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await waitFor(() => expect(idle()).toBe(true))
  })

  it('stays undimmed when the confirm dialog is cancelled', async () => {
    render(
      <FilterBar
        detachmentOptions={[{ id: 'd1', name: 'Site One' }]} canRecalc
        currentDetachment="d1" currentSa={null} currentFrom="2026-10-01" currentTo="2026-10-07" today="2026-10-09"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Recalculate deviations/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(idle()).toBe(true)
    expect(h.recalc).not.toHaveBeenCalled()
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.recalc.mockResolvedValue({ counts: { dtr: 1, ext: 0, und: 0 } })
    await recalculate()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts and does not refresh when nothing is owed', async () => {
    h.recalc.mockResolvedValue({ error: 'Admin role required.' })
    await recalculate()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Admin role required.'))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    ping.setReachable(false)
    const owing = renderHook(() => useSafeRefresh())
    await act(async () => { await owing.result.current({ message: 'unsaved' }) })
    toast.error.mockClear()
    ping.setReachable(true)
    h.recalc.mockResolvedValue({ error: 'Admin role required.' })
    await recalculate()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Admin role required.'))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})
