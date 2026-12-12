// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// confirmAwolCase / dismissAwolCandidate no longer revalidatePath, so the Review
// row must refresh itself on success (and only on success). The refresh goes through useSafeRefresh (h34):
// it probes /api/public/ping first and does nothing (offline toast) when the server is unreachable.

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  confirm: vi.fn(),
  dismiss: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
  usePathname: () => '/dashboard/admin/deployment/awol-notices',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/admin/deployment/awol-notices/actions', () => ({
  confirmAwolCase: mocks.confirm,
  dismissAwolCandidate: mocks.dismiss,
  bulkConfirmAwolCases: vi.fn(),
  bulkDismissAwolCandidates: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)

import ReviewConfirmClient from '@/app/dashboard/admin/deployment/awol-notices/ReviewConfirmClient'

const row = {
  id: 'c1', employeeId: 'e1', name: 'Juan Dela Cruz', guardCode: 'G001', detachment: 'Site A',
  detachmentId: 'd1', lastDuty: '2026-09-01', holdState: 'eligible' as const, periodCode: null,
  priorCount: 0, detectionReason: 'no_show', status: 'awol_unverified', contactNumber: null,
  addressStreet: '1 Main', addressBarangay: 'B', addressCity: 'C', addressPostal: '1000',
  pendingRbtd: null,
  filing: { bucket: 'never_filed', lastPresent: null, daysAfterDetection: null, daysSinceLastPresent: null },
  openedOn: '2026-09-02',
}

function setup() {
  return render(
    <ReviewConfirmClient rows={[row] as never} dmcGatePolicy="strict" today="2026-10-01" canEdit />,
  )
}

// The main button opens the one Confirm box; the confirm button inside it does the call.
async function confirmOne() {
  fireEvent.click(screen.getByRole('button', { name: /^Confirm AWOL… for / }))
  fireEvent.click(await dialogBtn('Confirm AWOL'))
}

async function dismissWithReason() {
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss — not AWOL…' }))
  fireEvent.change(await screen.findByPlaceholderText(/resigned in person/i), { target: { value: 'resigned in person' } })
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss case' }))
}

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  ping = stubPing()
  mocks.refresh.mockClear()
  mocks.confirm.mockReset()
  mocks.dismiss.mockReset()
})

describe('ReviewConfirmClient single-row actions', () => {
  it('confirm: refreshes once on success', async () => {
    mocks.confirm.mockResolvedValue({ ok: true })
    setup()
    await confirmOne()
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    expect(mocks.confirm).toHaveBeenCalledWith({ caseId: 'c1', reason: 'plain' })
  })

  it('confirm: with the server unreachable nothing is refreshed (the offline toast path)', async () => {
    ping.setReachable(false)
    mocks.confirm.mockResolvedValue({ ok: true })
    setup()
    await confirmOne()
    await waitFor(() => expect(ping.pings()).toBe(1))
    await settleProbes()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('confirm: no refresh on error', async () => {
    mocks.confirm.mockResolvedValue({ ok: false, error: 'Already confirmed' })
    setup()
    await confirmOne()
    expect(await screen.findByText('Already confirmed')).toBeTruthy()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('dismiss: refreshes on success', async () => {
    mocks.dismiss.mockResolvedValue({ ok: true, data: { awolUnverified: false } })
    setup()
    await dismissWithReason()
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
  })

  it('dismiss: still refreshes (and shows the note) when the guard stays awol_unverified', async () => {
    mocks.dismiss.mockResolvedValue({ ok: true, data: { awolUnverified: true } })
    setup()
    await dismissWithReason()
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/still AWOL \(Unverified\)/)).toBeTruthy()
  })

  it('dismiss: no refresh on error', async () => {
    mocks.dismiss.mockResolvedValue({ ok: false, error: 'Case is already closed.' })
    setup()
    await dismissWithReason()
    await waitFor(() => expect(mocks.dismiss).toHaveBeenCalled())
    expect(mocks.refresh).not.toHaveBeenCalled()
  })
})
