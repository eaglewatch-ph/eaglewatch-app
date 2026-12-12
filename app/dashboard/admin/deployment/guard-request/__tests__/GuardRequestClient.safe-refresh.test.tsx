// @vitest-environment jsdom
// h34 (#2109 sweep): the Guard Requests list repaints through useSafeRefresh, never a bare router.refresh(): a row action (main button or "Action ···" menu)
// and the bulk bar's four actions run, ok -> one refresh through the ping probe; ok with the server unreachable -> no router.refresh; a rejected call -> the
// fixed sentence (never the exception text), one breadcrumb, and a refresh only when it was not a sign-out. A failed row action says so ONCE.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { STORE_CLOSED_CONFIRM_LABEL } from '@/components/movements/StoreClosedRevertDialog'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  approve: vi.fn(),
  cancel: vi.fn(),
  reassign: vi.fn(),
  bulk: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/guard-request',
  useSearchParams: () => new URLSearchParams(''),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '?' }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('../actions', () => ({
  approveRequest: (...a: unknown[]) => h.approve(...a),
  flagRequest: vi.fn(), unflagRequest: vi.fn(),
  bulkTransitionRequests: (...a: unknown[]) => h.bulk(...a),
}))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => h.cancel(...a), unapproveRequest: vi.fn() }))
vi.mock('@/lib/guard-requests/revert-reassign-actions', () => ({ revertRequestAndReassign: (...a: unknown[]) => h.reassign(...a) }))
// The real pickers load detachments; this one just reports a pick ("Reassign to an open store" / the filter).
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

import GuardRequestClient from '../GuardRequestClient'
import { REQUEST_STATUS_TAXONOMY } from '../guard-request-config'

const ROW = {
  id: 'r1', status: 'pending', request_type: 'vacation_leave', guard_id: 'g1', guard_full_name: 'Juan Dela Cruz', guard_code: 'G-1', guard_position: 'SG',
  guard_photo_url: null, detachment_id: 'd1', detachment_name: 'Det One', start_date: '2030-01-01', end_date: '2030-01-03', filed_at: '2029-12-01T00:00:00Z',
  updated_at: null, reason: 'Family matter', admin_note: null, attachment_count: 0, submitted_by_name: 'Sup One', submitted_by_admin: false,
  edited_by_name: null, edited_by_is_admin: false, approval_snapshot: { start_date: '2030-01-01', end_date: null, reason: null },
}

function mount() {
  return render(
    <GuardRequestClient
      sections={[{ taxonomy: REQUEST_STATUS_TAXONOMY[0], rows: [ROW as never], totalRows: 1, page: 1, perPage: 10 }]}
      metrics={[]} initialQ="" initialType={null} initialDetachment={null} perPage={10} sortRaw={null} canEdit
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.approve.mockReset(); h.bulk.mockReset(); h.cancel.mockReset(); h.reassign.mockReset(); vi.clearAllMocks()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// The phone card and the table both render in jsdom (CSS hides one), so each control is found twice: the first is enough.
const approveBtn = () => screen.getAllByRole('button', { name: 'Approve for Juan Dela Cruz' })[0]
async function pickFromMenu(name: string) {
  fireEvent.keyDown(screen.getAllByRole('button', { name: 'Action ··· for Juan Dela Cruz' })[0], { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name }))
}

describe('GuardRequestClient row main action', () => {
  it('ok: refreshes once through the probe', async () => {
    h.approve.mockResolvedValue({ ok: true })
    mount(); fireEvent.click(approveBtn())
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.approve.mockResolvedValue({ ok: true })
    mount(); fireEvent.click(approveBtn())
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  // Failure caught (R1-S2 on PR #20): a failed row action showed its message twice (the pill's toast AND a second one from the optimistic runner).
  it('a returned error shows exactly ONE failure message', async () => {
    h.approve.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); fireEvent.click(approveBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Denied by server')
    expect(screen.queryByText('Denied by server')).toBeNull() // no inline copy of it either
    await expectRefreshed(h.refresh, 1) // the repaint after every attempt: a failed write may still have changed rows
    await settleProbes()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a REJECTED call shows the fixed sentence once (never the exception text), one breadcrumb, one refresh', async () => {
    h.approve.mockRejectedValue(new Error('Failed to find Server Action'))
    mount(); fireEvent.click(approveBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(String(toast.error.mock.calls[0][0])).not.toContain('Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-request:action')
    await expectRefreshed(h.refresh, 1)
  })

  it('a signed-out rejection shows the signed-out note and does not refresh', async () => {
    h.approve.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    mount(); fireEvent.click(approveBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    await expectNotRefreshed(h.refresh)
  })
})

describe('GuardRequestClient "Action ···" menu', () => {
  it('Cancel asks for a reason first (red confirm), then cancels and refreshes once', async () => {
    h.cancel.mockResolvedValue({ ok: true })
    mount(); await pickFromMenu('Cancel')
    await dialog()
    expect(h.cancel).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel request'))
    await waitFor(() => expect(h.cancel).toHaveBeenCalledTimes(1))
    await expectRefreshed(h.refresh, 1)
  })

  it('a returned error from the menu shows exactly ONE failure message', async () => {
    h.cancel.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); await pickFromMenu('Cancel')
    fireEvent.click(await dialogBtn('Cancel request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Denied by server')
  })
})

describe('GuardRequestClient bulk actions', () => {
  // The four bar buttons: Approve runs at once; the others ask first in the page's own dialog (Send back needs a reason).
  const ASK = [['Send back for changes', 'Send back for changes'], ['Cancel', 'Cancel request'], ['Return to Pending', 'Return to Pending']]
  async function tickAndPress(label: string) {
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Juan Dela Cruz\u2019s Vacation Leave request' })[0])
    fireEvent.click(await screen.findByRole('button', { name: label }))
  }
  async function answer(confirm: string) {
    await dialog()
    const box = screen.queryByLabelText(/Reason/)
    if (box) fireEvent.change(box, { target: { value: 'because' } })
    fireEvent.click(await dialogBtn(confirm))
  }

  it('Approve ok: refreshes once through the probe', async () => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    mount(); await tickAndPress('Approve')
    await expectRefreshed(h.refresh, 1)
    expect(h.bulk).toHaveBeenCalledWith(expect.objectContaining({ ids: ['r1'], toStatus: 'approved' }))
  })

  it.each(ASK)('%s asks first, then runs with the reason and refreshes once', async (label, confirm) => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    mount(); await tickAndPress(label)
    await dialog()
    expect(h.bulk).not.toHaveBeenCalled()
    await answer(confirm)
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(1))
    await expectRefreshed(h.refresh, 1)
  })

  it('dismissing the question runs nothing and refreshes nothing', async () => {
    mount(); await tickAndPress('Cancel')
    await dialog()
    fireEvent.click(await dialogBtn('Keep request'))
    expect(h.bulk).not.toHaveBeenCalled()
    await expectNotRefreshed(h.refresh)
  })

  it('REJECTED: a fixed sentence on the bar (never the exception text), one breadcrumb, one probed refresh', async () => {
    h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
    mount(); await tickAndPress('Approve')
    expect(await screen.findByText(/^Bulk approve failed — check your connection and try again/)).toBeTruthy()
    expect(screen.queryByText(/Server Action/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-request:bulk-approve')
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a signed-out rejection shows the signed-out note and does not refresh', async () => {
    h.bulk.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    mount(); await tickAndPress('Approve')
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error shows its text once and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ ok: false, error: 'Not allowed' })
    mount(); await tickAndPress('Approve')
    expect(await screen.findByText('Not allowed')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('a partly failed run names the failures', async () => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: false, error: 'Locked' }] })
    mount(); await tickAndPress('Approve')
    expect(await screen.findByText('1 of 1 failed: Locked')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })
})

describe('GuardRequestClient store-closed confirm ("Restore without a store")', () => {
  const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Aldo' }
  const refuse = { ok: false, error: 'Aldo would go back to Old Store, which closed.', storeClosed: closed }
  async function confirmRestore() {
    mount(); await pickFromMenu('Cancel')
    fireEvent.click(await dialogBtn('Cancel request'))
    await dialog()
    fireEvent.click(await dialogBtn(STORE_CLOSED_CONFIRM_LABEL))
  }

  it('ok re-run: refreshes once through the probe', async () => {
    h.cancel.mockResolvedValueOnce(refuse).mockResolvedValueOnce({ ok: true })
    await confirmRestore()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok re-run with the server unreachable: no router.refresh', async () => {
    h.cancel.mockResolvedValueOnce(refuse).mockResolvedValueOnce({ ok: true })
    ping.setReachable(false)
    await confirmRestore()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error on the re-run toasts and does not refresh when nothing is owed', async () => {
    h.cancel.mockResolvedValueOnce(refuse).mockResolvedValueOnce({ ok: false, error: 'Still refused' })
    await confirmRestore()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Still refused', { duration: 5000 }))
    await expectRefreshed(h.refresh, 1) // only the first (refused) attempt's repaint: the re-run owes none
  })
  // #2435: the licence retry's failure was only toasted, so a store that closed meanwhile was a dead end, and the Reassign dropped the reason.
  describe('a licence reason already given, then the store is closed', () => {
    const licence = { ok: false, error: 'Licence expired on 5 Mar 2026', licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true, unprovable: false } }
    async function giveReasonThenMeetClosedStore() {
      h.cancel.mockResolvedValueOnce(licence).mockResolvedValueOnce(refuse)
      mount(); await pickFromMenu('Cancel')
      fireEvent.click(await dialogBtn('Cancel request'))
      fireEvent.change(await screen.findByLabelText('Reason for override'), { target: { value: 'approved by ops' } })
      fireEvent.click(await dialogBtn('Complete with this reason'))
      await waitFor(() => expect(h.cancel).toHaveBeenCalledTimes(2))
      expect(h.cancel.mock.calls[1][0]).toMatchObject({ licenceOverrideReason: 'approved by ops' })
      // The store prompt replaced the licence box through a queue advance: it ignores input for QUEUE_ADVANCE_SETTLE_MS.
      await dialog()
      await waitFor(async () => expect(await dialogBtn(STORE_CLOSED_CONFIRM_LABEL)).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 2500 })
    }

    it('Restore without a store re-sends the cancel WITH the reason; no second licence box', async () => {
      h.cancel.mockResolvedValue({ ok: true })
      await giveReasonThenMeetClosedStore()
      fireEvent.click(await dialogBtn(STORE_CLOSED_CONFIRM_LABEL))
      await waitFor(() => expect(h.cancel).toHaveBeenCalledTimes(3))
      expect(h.cancel.mock.calls[2][0]).toMatchObject({ confirmClosedStore: true, licenceOverrideReason: 'approved by ops' })
      expect(screen.queryByLabelText('Reason for override')).toBeNull()
    })

    it('Reassign to an open store sends the reason too; no second licence box', async () => {
      h.reassign.mockResolvedValue({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
      await giveReasonThenMeetClosedStore()
      fireEvent.click(await dialogBtn('Reassign to an open store'))
      fireEvent.click(await within(await dialog()).findByText('pick Open Mall'))
      fireEvent.click(await dialogBtn('Put back and reassign'))
      await waitFor(() => expect(h.reassign).toHaveBeenCalledTimes(1))
      expect(h.reassign).toHaveBeenCalledWith(expect.objectContaining({ request_id: 'r1', kind: 'cancel', detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' }))
      expect(screen.queryByLabelText('Reason for override')).toBeNull()
    })
  })
})
