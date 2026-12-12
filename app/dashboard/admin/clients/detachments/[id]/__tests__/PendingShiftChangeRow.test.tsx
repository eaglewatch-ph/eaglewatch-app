import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, UNSAVED_EDITS_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const approveShiftChange = vi.fn()
const rejectShiftChange = vi.fn()
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({
  approveShiftChange: (...a: unknown[]) => approveShiftChange(...a),
  rejectShiftChange: (...a: unknown[]) => rejectShiftChange(...a),
}))

import PendingShiftChangeRow from '../PendingShiftChangeRow'

const APPROVE_REJECTED = 'Approve failed — check your connection and try again. It may already be approved.'
const REJECT_REJECTED = 'Reject failed — check your connection and try again. It may already be rejected.'

const renderRow = () =>
  render(
    <ul>
      <PendingShiftChangeRow
        id="sc-1" shiftLabel="Day shift" requesterName="Reyes" requestedAt="2026-10-01T00:00:00Z"
        oldRange="06:00–14:00" newRange="07:00–15:00" proofUrl="https://example.test/proof"
      />
    </ul>,
  )

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() }) // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PendingShiftChangeRow — rejected approve / reject', () => {
  it('a rejected approve shows the fixed sentence (never the caught text), records it and re-reads once', async () => {
    approveShiftChange.mockRejectedValueOnce(new Error('Read-only access'))
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(APPROVE_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Read-only access/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:approve-shift-change')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected approve with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays and the buttons unlock', async () => {
    ping.setReachable(false)
    approveShiftChange.mockRejectedValueOnce(new Error('network'))
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(APPROVE_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(APPROVE_REJECTED)).toBeInTheDocument()
  })

  it('a rejected reject with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays', async () => {
    ping.setReachable(false)
    rejectShiftChange.mockRejectedValueOnce(new Error('network'))
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    expect(await screen.findByText(REJECT_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected reject shows the fixed sentence (never the caught text), records it and re-reads once', async () => {
    rejectShiftChange.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    expect(await screen.findByText(REJECT_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:reject-shift-change')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection shows nothing, records nothing and does not refresh', async () => {
    approveShiftChange.mockRejectedValueOnce(nextRedirect())
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveShiftChange).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).not.toBeDisabled())
    expect(screen.queryByText(APPROVE_REJECTED)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('PendingShiftChangeRow — an ok result is repainted by the server revalidate alone', () => {
  it('approve ok: NO client refresh and no probe (approveShiftChange revalidates), the buttons unlock', async () => {
    approveShiftChange.mockResolvedValueOnce(undefined)
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveShiftChange).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBe(0)
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('approve ok with the server unreachable: still no refresh and no connection toast', async () => {
    ping.setReachable(false)
    approveShiftChange.mockResolvedValueOnce(undefined)
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveShiftChange).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reject ok: NO client refresh and no probe, even with the server unreachable', async () => {
    ping.setReachable(false)
    rejectShiftChange.mockResolvedValueOnce(undefined)
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    await waitFor(() => expect(rejectShiftChange).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm reject' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('an ok result settles the connection toast / owed refresh a rejected attempt left (the revalidate covers it)', async () => {
    ping.setReachable(false)
    approveShiftChange.mockRejectedValueOnce(new Error('network'))
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    ping.setReachable(true)
    approveShiftChange.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Catches: approving a request filed before the 12 h cap (06:00-06:00) showing "check your connection, it may already be
// approved" forever, because the server's validation text is redacted and a retry can never succeed.
describe('PendingShiftChangeRow — a request over the 12 h cap', () => {
  it('shows the cap message, disables Approve (never calls it) and keeps Reject available', () => {
    render(
      <ul>
        <PendingShiftChangeRow
          id="sc-2" shiftLabel="Day shift" requesterName="Reyes" requestedAt="2026-10-01T00:00:00Z"
          oldRange="06:00–14:00" newRange="06:00 – 06:00" proofUrl="https://example.test/proof"
          windowError="A shift can be at most 12 hours"
        />
      </ul>,
    )
    expect(screen.getByText(/A shift can be at most 12 hours/)).toBeInTheDocument()
    const approveBtn = screen.getByRole('button', { name: 'Approve' })
    expect(approveBtn).toBeDisabled()
    fireEvent.click(approveBtn)
    expect(approveShiftChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled()
  })
})
