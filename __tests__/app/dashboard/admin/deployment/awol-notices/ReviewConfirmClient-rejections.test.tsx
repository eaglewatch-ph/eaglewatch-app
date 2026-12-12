// @vitest-environment jsdom
// ReviewConfirmClient: every write (confirm, dismiss, bulk confirm, bulk dismiss) that REJECTS shows fixed text (never the exception), leaves one
// breadcrumb and refreshes once through the probe (the write may have landed); nothing is refreshed while the server is unreachable or the user is
// signed out; a redirect is quiet; a returned error refreshes only when an earlier rejection left a refresh owed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { clickWhenEnabled, confirmBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(), confirm: vi.fn(), dismiss: vi.fn(), bulkConfirm: vi.fn(), bulkDismiss: vi.fn(), breadcrumb: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
  usePathname: () => '/dashboard/admin/deployment/awol-notices',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/admin/deployment/awol-notices/actions', () => ({
  confirmAwolCase: mocks.confirm,
  dismissAwolCandidate: mocks.dismiss,
  bulkConfirmAwolCases: mocks.bulkConfirm,
  bulkDismissAwolCandidates: mocks.bulkDismiss,
}))
vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => mocks.breadcrumb(...a) }))

import ReviewConfirmClient from '@/app/dashboard/admin/deployment/awol-notices/ReviewConfirmClient'

const row = {
  id: 'c1', employeeId: 'e1', name: 'Juan Dela Cruz', guardCode: 'G001', detachment: 'Site A',
  detachmentId: 'd1', lastDuty: '2026-09-01', holdState: 'eligible' as const, periodCode: null,
  priorCount: 0, detectionReason: 'no_show', status: 'awol_unverified', contactNumber: null,
  addressStreet: '1 Main', addressBarangay: 'B', addressCity: 'C', addressPostal: '1000',
  pendingRbtd: null,
  filing: { bucket: 'resumed', lastPresent: '2026-09-20', daysAfterDetection: 3, daysSinceLastPresent: 5 },
  openedOn: '2026-09-02',
}
const setup = () => render(<ReviewConfirmClient rows={[row] as never} dmcGatePolicy="strict" today="2026-10-01" canEdit />)

const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const

// Each handler: how to trigger it, which action mock it calls, its breadcrumb area and its fixed text.
const confirmOne = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Confirm AWOL…' })) // the menu item: this row is Back on DTR, so its main button is Dismiss
  await clickWhenEnabled(confirmBtn('Confirm AWOL'))
}
const dismissOne = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss — not AWOL…' }))
  fireEvent.change(await screen.findByPlaceholderText(/resigned in person/i), { target: { value: 'resigned in person' } })
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss case' }))
}
const select = () => fireEvent.click(screen.getByRole('checkbox', { name: `Select ${row.name}` }))
const bulkConfirm = async () => {
  select()
  fireEvent.click(screen.getByRole('button', { name: /^Confirm 1 selected/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm 1 case' }))
}
const bulkDismiss = async () => {
  select()
  fireEvent.click(screen.getByRole('button', { name: /^Dismiss 1 resumed/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss 1 case' }))
}
const HANDLERS = [
  { name: 'confirm', act: confirmOne, fn: () => mocks.confirm, area: 'awol-review:confirm', text: 'Confirm failed — check your connection and try again. It may already be confirmed.' },
  { name: 'dismiss', act: dismissOne, fn: () => mocks.dismiss, area: 'awol-review:dismiss', text: 'Dismiss failed — check your connection and try again. It may already be dismissed.' },
  { name: 'bulk confirm', act: bulkConfirm, fn: () => mocks.bulkConfirm, area: 'awol-review:bulk-confirm', text: 'Bulk confirm failed — check your connection and try again. It may already be applied.' },
  { name: 'bulk dismiss', act: bulkDismiss, fn: () => mocks.bulkDismiss, area: 'awol-review:bulk-dismiss', text: 'Bulk dismiss failed — check your connection and try again. It may already be applied.' },
] as const

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  for (const k of ['confirm', 'dismiss', 'bulkConfirm', 'bulkDismiss'] as const) mocks[k].mockReset()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe.each(HANDLERS)('ReviewConfirmClient $name: a rejected call', (h) => {
  it('shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    h.fn().mockRejectedValue(new Error('boom: internal detail'))
    setup()
    await h.act()
    expect((await screen.findAllByText(h.text)).length).toBeGreaterThan(0)
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', h.area)
    await expectRefreshed(mocks.refresh, 1)
  })

  it('with the server unreachable: the text stays, nothing is refreshed', async () => {
    ping.setReachable(false)
    h.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    setup()
    await h.act()
    expect((await screen.findAllByText(h.text)).length).toBeGreaterThan(0)
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(mocks.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no probe, no refresh', async (_n, make) => {
    h.fn().mockRejectedValue(make())
    setup()
    await h.act()
    expect((await screen.findAllByText(SIGNED_OUT_NOTE)).length).toBeGreaterThan(0)
    await expectNotRefreshed(mocks.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing, records nothing and refreshes nothing', async () => {
    h.fn().mockRejectedValue(nextRedirect())
    setup()
    await h.act()
    await waitFor(() => expect(h.fn()).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(mocks.refresh)
    expect(mocks.breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(h.text)).toBeNull()
  })
})

describe('ReviewConfirmClient: a returned error owes a refresh only after an earlier rejection', () => {
  it('rejection -> unreachable -> returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    mocks.confirm.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    setup()
    await confirmOne()
    expect(await screen.findByText(HANDLERS[0].text)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled()) // the connection-lost toast: a refresh is owed
    await waitFor(() => expect(confirmBtn('Confirm AWOL')()).toBeEnabled()) // the Confirm box's button comes back after the rejection
    ping.setReachable(true)
    mocks.confirm.mockResolvedValueOnce({ ok: false, error: 'Already confirmed' })
    await clickWhenEnabled(confirmBtn('Confirm AWOL')) // the Confirm box stayed open with the fixed text
    expect(await screen.findByText('Already confirmed')).toBeTruthy()
    await expectRefreshed(mocks.refresh, 1)
  })

  it('a returned error with nothing owed refreshes nothing', async () => {
    mocks.bulkConfirm.mockResolvedValue({ ok: false, error: 'No access' })
    setup()
    await bulkConfirm()
    expect(await screen.findByText('No access')).toBeTruthy()
    await expectNotRefreshed(mocks.refresh)
  })
})
