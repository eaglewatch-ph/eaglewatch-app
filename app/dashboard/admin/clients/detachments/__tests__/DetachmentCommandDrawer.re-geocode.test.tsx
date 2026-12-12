// @vitest-environment jsdom
// Re-geocode in the detachment drawer: runSingleGeocode revalidates on every ok path, so an ok result needs NO client refresh (one repaint
// owner, house rule h21); a returned error refreshes only when an earlier rejection left one owed; a rejected call shows fixed text, one
// breadcrumb and one probed refresh (none when signed out); onGeocoded (the map host's own reload) is still called on ok.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const h = vi.hoisted(() => ({ refresh: vi.fn(), geocode: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('../command-drawer-data', () => ({
  getDetachmentCommandData: () => new Promise(() => {}),
  getDetachmentExperienceTrend: () => new Promise(() => {}),
}))
vi.mock('../geocode-actions', () => ({ runSingleGeocode: (...a: unknown[]) => h.geocode(...a) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))

import DetachmentCommandDrawer from '../DetachmentCommandDrawer'

const clipboard = {
  name: 'Alpha Mall', contact_number: null, address_1: null, address_2: null,
  city: 'Makati', uniform_type: null, duty_ds_start: null,
}
const onGeocoded = vi.fn()
const REJECTED = 'Re-geocode failed — check your connection and try again. It may already be mapped.'

let ping: ReturnType<typeof stubPing>
beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => {
  vi.clearAllMocks()
  h.geocode.mockReset()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function reGeocode() {
  render(
    <DetachmentCommandDrawer
      open onOpenChange={() => {}} id="d1" name="Alpha Mall" status="operational" detachmentId={null}
      clipboard={clipboard} dcName={null} dcContact={null} area={null} city="Makati"
      rosterClusterIds={['d1']} canEdit canRoster onGeocoded={onGeocoded}
    />,
  )
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Re-geocode' }))
}

describe('detachment drawer re-geocode: repaint ownership', () => {
  it('ok: the server revalidated, so there is NO client refresh (and no probe); the host callback still runs', async () => {
    h.geocode.mockResolvedValue({ ok: true, precision: 'rooftop', source: 'google' })
    await reGeocode()
    expect(await screen.findByText('Mapped — rooftop via google')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
    expect(onGeocoded).toHaveBeenCalledTimes(1)
  })

  it('ok with the server unreachable: still no refresh and no connection toast', async () => {
    ping.setReachable(false)
    h.geocode.mockResolvedValue({ ok: true, precision: 'rooftop', source: 'google' })
    await reGeocode()
    expect(await screen.findByText('Mapped — rooftop via google')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a returned error shows it and refreshes nothing when nothing is owed', async () => {
    h.geocode.mockResolvedValue({ error: 'This pin is locked (set manually).' })
    await reGeocode()
    expect(await screen.findByText('This pin is locked (set manually).')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(onGeocoded).not.toHaveBeenCalled()
  })

  it('rejection -> unreachable probe -> returned error: the owed refresh runs once', async () => {
    h.geocode.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    ping.setReachable(false)
    await reGeocode()
    expect(await screen.findByText(REJECTED)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled()) // the connection-lost toast: a refresh is owed
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.geocode.mockResolvedValueOnce({ error: 'This pin is locked (set manually).' })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Re-geocode' }))
    expect(await screen.findByText('This pin is locked (set manually).')).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
  })
})

describe('detachment drawer re-geocode: a rejected call', () => {
  it('shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    h.geocode.mockRejectedValue(new Error('boom: internal detail'))
    await reGeocode()
    expect(await screen.findByText(REJECTED)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:re-geocode')
    await expectRefreshed(h.refresh, 1)
    // The pin may have been written with only the response lost: the host (map) reloads its own pins once the refresh ran.
    expect(onGeocoded).toHaveBeenCalledTimes(1)
  })

  it('with the server unreachable: the text shows, nothing is refreshed and the host is not told to reload', async () => {
    ping.setReachable(false)
    h.geocode.mockRejectedValue(new TypeError('Failed to fetch'))
    await reGeocode()
    expect(await screen.findByText(REJECTED)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
    expect(onGeocoded).not.toHaveBeenCalled()
  })

  it.each([
    ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
    ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
  ])('signed out (%s): the signed-out note, no refresh', async (_name, make) => {
    h.geocode.mockRejectedValue(make())
    await reGeocode()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect is navigating away: no text, no breadcrumb, no refresh', async () => {
    h.geocode.mockRejectedValue(nextRedirect())
    await reGeocode()
    await waitFor(() => expect(h.geocode).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(REJECTED)).toBeNull()
    expect(onGeocoded).not.toHaveBeenCalled()
  })
})

