import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// withdrawMyDoc201Renewal no longer revalidatePath(): MyDocumentsList.onWithdraw is the one repaint.
// success -> x1; returned { error } -> x0 except the stale-list conflicts (x1); a REJECTED call may follow a
// committed withdraw -> PR B message + breadcrumb + x1. Busy is cleared in finally: before, a rejection left the
// card stuck on "Working…".
const { refresh, breadcrumb, withdraw } = vi.hoisted(() => ({ refresh: vi.fn(), breadcrumb: vi.fn(), withdraw: vi.fn() }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({
  submitMyDoc201Renewal: vi.fn(), loadMyRenewalAddress: vi.fn(), withdrawMyDoc201Renewal: withdraw, getMyRecordScanUrl: vi.fn(), getMySubmissionScanUrl: vi.fn(),
}))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))

import MyDocumentsList, { type MyDocRow } from '../MyDocumentsList'
const STALE_MESSAGES = ['Submission not found.', 'Only pending submissions can be withdrawn.', 'This submission was already decided.']

const ROWS: MyDocRow[] = [{
  docKey: 'nbi_clearance', label: 'NBI Clearance', expiry: '2026-12-01', state: 'ok', daysUntil: 50, hasRecordScan: false,
  pending: { id: 'sub-1', proposedExpiry: '2027-12-01' }, rejected: null,
}]
const MSG = 'Withdraw failed — check your connection and try again. The submission may already be withdrawn.'

async function confirmWithdraw() {
  render(<MyDocumentsList rows={ROWS} employeeId="e-1" employeeName="Juan" today="2026-11-09" />)
  fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
  const dlg = await screen.findByRole('alertdialog')
  fireEvent.click(within(dlg).getByRole('button', { name: 'Withdraw' }))
  await waitFor(() => expect(withdraw).toHaveBeenCalledTimes(1))
  expect(withdraw).toHaveBeenCalledWith('sub-1')
}
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled())

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => { vi.resetAllMocks(); ping = stubPing() })

describe('MyDocumentsList.onWithdraw — one render per click', () => {
  it('success: banner, refresh x1', async () => {
    withdraw.mockResolvedValue({ ok: true })
    await confirmWithdraw()
    await screen.findByText('Submission withdrawn. You can submit a new one any time.')
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } that left the list right (authz): banner, refresh x0, busy restored', async () => {
    withdraw.mockResolvedValue({ error: 'Not authorised.' })
    await confirmWithdraw()
    await screen.findByText('Not authorised.')
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the flag, not the message text, decides the repaint: same message without stale: refresh x0', async () => {
    withdraw.mockResolvedValue({ error: 'This submission was already decided.' })
    await confirmWithdraw()
    await screen.findByText('This submission was already decided.')
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each(STALE_MESSAGES)(
    'stale-list conflict %j ({ stale: true }): banner, refresh x1, busy restored', async (error) => {
      withdraw.mockResolvedValue({ error, stale: true })
      await confirmWithdraw()
      await screen.findByText(error)
      await settled()
      expect(refresh).toHaveBeenCalledTimes(1)
    })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, card NOT stuck on "Working…"', async () => {
    withdraw.mockRejectedValue(new Error('socket hang up'))
    await confirmWithdraw()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201:my-renewal-withdraw')
    await settled()
    expect(screen.queryByText('Working…')).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(ping.pings()).toBe(1)
  })

  it('a returned non-stale error after an earlier unreachable rejection repaints once (the refresh was owed)', async () => {
    ping.setReachable(false)
    withdraw.mockRejectedValueOnce(new Error('socket hang up'))
    await confirmWithdraw()
    await screen.findByText(MSG)
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    withdraw.mockResolvedValue({ error: 'Not authorised.' })
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    const dlg = await screen.findByRole('alertdialog')
    fireEvent.click(within(dlg).getByRole('button', { name: 'Withdraw' }))
    await screen.findByText('Not authorised.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('MyDocumentsList.onWithdraw — server unreachable', () => {
  it('rejects with the server down: no refresh, the connection toast shows, the failure text stays, the card is not stuck', async () => {
    ping.setReachable(false)
    withdraw.mockRejectedValue(new Error('socket hang up'))
    await confirmWithdraw()
    await screen.findByText(MSG)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeTruthy()
  })
})

describe('withdraw confirm copy tells the truth about the scan', () => {
  it('says the submission is withdrawn now and the scan is deleted within about 3 days, never "will be removed"', async () => {
    render(<MyDocumentsList rows={ROWS} employeeId="e-1" employeeName="Juan" today="2026-11-09" />)
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    const dlg = await screen.findByRole('alertdialog')
    expect(dlg).toHaveTextContent('NBI Clearance — your submission is withdrawn right away and the document returns to its previous status.')
    expect(dlg).toHaveTextContent('The uploaded scan is deleted within about 3 days.')
    expect(dlg).toHaveTextContent('You can submit again any time.')
    expect(dlg).not.toHaveTextContent(/will be removed/)
  })
})
