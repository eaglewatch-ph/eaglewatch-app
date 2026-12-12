import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const { refresh, setClientLogoPublic, markShowcaseAudited } = vi.hoisted(() => ({
  refresh: vi.fn(), setClientLogoPublic: vi.fn(), markShowcaseAudited: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/clients/companies/logos/actions', () => ({ setClientLogoPublic }))
vi.mock('./actions', () => ({ markShowcaseAudited }))

import PublicPreviewPane, { type ConsentRow } from './PublicPreviewPane'

const payload = {
  updatedAt: '2026-10-01T00:00:00Z', stats: { sites: 1, cities: 1, clients: 1, guardsDeployed: 1 }, cities: [], consentedClients: [],
} as unknown as Parameters<typeof PublicPreviewPane>[0]['payload']
const diff = { changed: false, hasPrev: true, addedClients: [], removedClients: [], addedCities: [], removedCities: [] } as Parameters<typeof PublicPreviewPane>[0]['diff']
const clients: ConsentRow[] = [{ id: 'c1', name: 'Client One', logoPublic: false, sectors: [] }]

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// setClientLogoPublic revalidates this route, so the action response itself repaints the page with the new consent. A probe + router.refresh() after it was a
// second full render of the force-dynamic page on every click (hard-rules h21).
describe('PublicPreviewPane — consent toggle', () => {
  it('an ok toggle runs no probe and no refresh: the action response already carries the new page', async () => {
    setClientLogoPublic.mockResolvedValue({ ok: true })
    const { rerender } = render(<PublicPreviewPane payload={payload} clients={clients} diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: 'Private' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '…' })).toBeNull())
    await settleProbes()
    expect(setClientLogoPublic).toHaveBeenCalledWith('c1', true)
    expect(ping.pings()).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
    // Next resolves the action before it commits the revalidated tree: the row re-enables while the props are still the old ones, so it must show the
    // consent the server confirmed (a second click would otherwise flip from the stale 'Private' and submit the same value again).
    expect(screen.getByRole('button', { name: 'Public' })).toBeEnabled()
    // Props that carry the confirmed value retire it (per row, see below): what they say is shown from then on.
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...clients[0], logoPublic: true }]} diff={diff} />)
    expect(screen.getByRole('button', { name: 'Public' })).toBeInTheDocument()
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...clients[0], logoPublic: false }]} diff={diff} />)
    expect(screen.getByRole('button', { name: 'Private' })).toBeInTheDocument()
  })
})

// Two toggles in flight at once: A's revalidated props can commit while B's action is still running. B's confirmed value must then still be shown (built on
// the LATEST props, not the ones it was clicked on) and B must stay locked until its own action returns.
describe('PublicPreviewPane — overlapping consent toggles', () => {
  it('row A\'s fresh props landing while row B is in flight neither re-enables B nor drops its confirmed value', async () => {
    const two: ConsentRow[] = [{ id: 'c1', name: 'Client One', logoPublic: false, sectors: [] }, { id: 'c2', name: 'Client Two', logoPublic: false, sectors: [] }]
    const resolvers: Record<string, () => void> = {}
    setClientLogoPublic.mockImplementation((id: string) => new Promise((resolve) => { resolvers[id] = () => resolve({ ok: true }) }))
    const rowBtn = (name: string) => within(screen.getByText(name).closest('tr') as HTMLElement).getByRole('button')
    const { rerender } = render(<PublicPreviewPane payload={payload} clients={two} diff={diff} />)
    fireEvent.click(rowBtn('Client One'))
    fireEvent.click(rowBtn('Client Two'))
    expect(rowBtn('Client One')).toBeDisabled()
    expect(rowBtn('Client Two')).toBeDisabled()

    await act(async () => { resolvers.c1() })
    // A's revalidated tree commits (new props identity; B's row is still the old value there).
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...two[0], logoPublic: true }, { ...two[1] }]} diff={diff} />)
    expect(rowBtn('Client One')).toHaveTextContent('Public')
    expect(rowBtn('Client Two')).toBeDisabled() // A resolving must not unlock B mid-flight

    await act(async () => { resolvers.c2() })
    expect(rowBtn('Client Two')).toBeEnabled()
    expect(rowBtn('Client Two')).toHaveTextContent('Public') // B's confirmed value, not the stale 'Private'
    expect(ping.pings()).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Catches (#2851): the confirmed-consent overlay retired by array identity. Row B's action returns while row A's revalidated props (rendered before B's write) are the
// ones that commit next: a new array with B's row still at the old value dropped B's confirmed value, so B re-enabled on the stale label and a click resubmitted it.
// The overlay must retire per row, only once that row's own props carry the confirmed value.
describe('PublicPreviewPane — confirmed value retires per row', () => {
  it('a new props array that still has the row at its old value keeps the confirmed value; props that carry it retire the overlay', async () => {
    const two: ConsentRow[] = [{ id: 'c1', name: 'Client One', logoPublic: false, sectors: [] }, { id: 'c2', name: 'Client Two', logoPublic: true, sectors: [] }]
    setClientLogoPublic.mockResolvedValue({ ok: true })
    const rowBtn = (name: string) => within(screen.getByText(name).closest('tr') as HTMLElement).getByRole('button')
    const { rerender } = render(<PublicPreviewPane payload={payload} clients={two} diff={diff} />)
    fireEvent.click(rowBtn('Client Two')) // public -> private
    await waitFor(() => expect(rowBtn('Client Two')).toBeEnabled())
    expect(rowBtn('Client Two')).toHaveTextContent('Private')

    // A's revalidation lands: a new array, row Two still at its pre-write value.
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...two[0], logoPublic: true }, { ...two[1] }]} diff={diff} />)
    expect(rowBtn('Client Two')).toHaveTextContent('Private')

    // Row Two's own revalidated props arrive: the server value is shown, and a later change from elsewhere is not masked by the old overlay.
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...two[0], logoPublic: true }, { ...two[1], logoPublic: false }]} diff={diff} />)
    expect(rowBtn('Client Two')).toHaveTextContent('Private')
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...two[0], logoPublic: true }, { ...two[1], logoPublic: true }]} diff={diff} />)
    expect(rowBtn('Client Two')).toHaveTextContent('Public')
  })
})

// Catches (R2-B4, R3-B2, R3-B3): the confirmed value outliving its usefulness, or being dropped on time alone. If the row's props never carry it (another admin
// restored the old value before the revalidation read the row, or the update matched no row) the button kept the stale confirmation until a full reload; but
// falling back to the pre-write props on a timer alone showed the opposite of what the server stored when the revalidated tree was merely slow.
describe('PublicPreviewPane — a confirmation the props never carry', () => {
  const one: ConsentRow[] = [{ id: 'c1', name: 'Client One', logoPublic: true, sectors: [] }]
  const withTimers = async (run: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try { await run() } finally { vi.useRealTimers() }
  }
  const confirmPrivate = async () => {
    setClientLogoPublic.mockResolvedValue({ ok: true })
    const view = render(<PublicPreviewPane payload={payload} clients={one} diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: 'Public' }))
    await act(async () => {})
    expect(screen.getByRole('button', { name: 'Private' })).toBeEnabled()
    return view
  }

  it('past the bound it keeps the confirmed value, re-reads once, and returns to the props only when the re-read delivers them', async () => {
    await withTimers(async () => {
      const { rerender } = await confirmPrivate()
      // Props that arrive inside the window and still say Public (someone restored it) do not flicker the label.
      rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...one[0] }]} diff={diff} />)
      expect(screen.getByRole('button', { name: 'Private' })).toBeInTheDocument()
      await act(async () => { vi.advanceTimersByTime(60_000) })
      await act(async () => {})
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Private' })).toBeInTheDocument() // no fresh read yet: never the pre-write value on time alone
      rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...one[0] }]} diff={diff} />) // the re-read's props
      expect(screen.getByRole('button', { name: 'Public' })).toBeInTheDocument()
      expect(refresh).toHaveBeenCalledTimes(1)
    })
  })

  it('past the bound with no props arriving it asks once and keeps the confirmed value', async () => {
    await withTimers(async () => {
      await confirmPrivate()
      await act(async () => { vi.advanceTimersByTime(60_000) })
      await act(async () => {})
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Private' })).toBeInTheDocument()
    })
  })

  // R4-B2: the expiry timer re-read ran with the payload captured at click time; when a newer payload had arrived and the re-read was unreachable, the stale marker was set
  // on the old payload and cleared at once, so the admin kept an unverified consent value with no notice and no Retry.
  it('an unreachable expiry re-read after a newer payload arrived still shows the out-of-date notice with Retry', async () => {
    await withTimers(async () => {
      const { rerender } = await confirmPrivate()
      rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...one[0] }]} diff={diff} />) // newer payload, row still disagrees with the confirmation
      ping.setReachable(false)
      await act(async () => { vi.advanceTimersByTime(60_000) })
      await act(async () => {})
      await act(async () => {})
      await act(async () => {}) // the probe is a microtask chain; findBy* would wait on the faked timers
      expect(screen.getByText(/preview may be out of date/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })
  })

  // R3-B3: an older confirmation's timer must not end a newer confirmation of the same value on the same row.
  it('an older timer does not expire a newer confirmation of the same value', async () => {
    await withTimers(async () => {
      const { rerender } = await confirmPrivate() // confirmed Private at t0
      rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...one[0], logoPublic: false }]} diff={diff} />) // props carry it: retired
      rerender(<PublicPreviewPane payload={{ ...payload }} clients={[{ ...one[0], logoPublic: true }]} diff={diff} />) // restored elsewhere
      expect(screen.getByRole('button', { name: 'Public' })).toBeInTheDocument()
      await act(async () => { vi.advanceTimersByTime(6_000) })
      fireEvent.click(screen.getByRole('button', { name: 'Public' }))
      await act(async () => {})
      expect(screen.getByRole('button', { name: 'Private' })).toBeInTheDocument() // newer confirmation at t0+6s
      await act(async () => { vi.advanceTimersByTime(5_000) }) // t0+11s: the first timer's moment, not the second's
      expect(refresh).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Private' })).toBeInTheDocument()
    })
  })
})

// markShowcaseAudited revalidates nothing, so Mark audited still re-reads the page itself. A silent refresh arms no online retry and this route has no
// settler: without the notice a failed ping left the audit diff on the old public data with nothing telling the admin.
describe('PublicPreviewPane — unreachable refresh', () => {
  it('a Mark audited whose refresh cannot reach the server shows the out-of-date notice; Retry refreshes and clears it', async () => {
    ping.setReachable(false)
    markShowcaseAudited.mockResolvedValue({ ok: true })
    const { rerender } = render(<PublicPreviewPane payload={payload} clients={clients} diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark audited' }))
    expect(await screen.findByText(/preview may be out of date/i)).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
    expect(markShowcaseAudited).toHaveBeenCalledTimes(1)

    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(screen.queryByText(/preview may be out of date/i)).toBeNull()
    rerender(<PublicPreviewPane payload={{ ...payload }} clients={clients} diff={diff} />)
    expect(screen.queryByText(/preview may be out of date/i)).toBeNull()
  })
})

// Catches: a server-action call that REJECTS (dropped connection, deploy) escaping toggle()/audit(): the row stayed on a disabled '…' and Mark audited on
// 'Saving…' for good, with no message (h34, #2850). The route has no Toaster, so the note uses the pane's own surface (alert), like an `ok:false` result.
describe('PublicPreviewPane — a rejected server-action call', () => {
  it('a rejected toggle unlocks the row, shows the fixed retry note and re-reads the page', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    setClientLogoPublic.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<PublicPreviewPane payload={payload} clients={clients} diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: 'Private' }))
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Update failed — check your connection and try again. It may already be updated.'))
    expect(screen.getByRole('button', { name: 'Private' })).toBeEnabled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the write may have landed: show its real state
  })

  it('a rejected Mark audited leaves "Saving…", shows the fixed retry note and re-reads the page', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    markShowcaseAudited.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<PublicPreviewPane payload={payload} clients={clients} diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark audited' }))
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Mark audited failed — check your connection and try again. It may already be saved.'))
    expect(screen.getByRole('button', { name: 'Mark audited' })).toBeEnabled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Catches: the retry note telling a signed-out admin to "check your connection", and the recovery refresh bouncing the session-less page to /login.
  it('a signed-out rejection reads as the signed-out note and does not refresh', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    setClientLogoPublic.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<PublicPreviewPane payload={payload} clients={clients} diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: 'Private' }))
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(screen.getByRole('button', { name: 'Private' })).toBeEnabled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
