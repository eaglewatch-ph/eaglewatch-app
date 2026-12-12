// @vitest-environment jsdom
// h34 (#2109 sweep): the Guard Requests list repaints through useSafeRefresh, never a bare router.refresh(): a row action (main button or "Action ···" menu)
// and the bulk bar's four actions run, ok -> one refresh through the ping probe; ok with the server unreachable -> no router.refresh; a rejected call -> the
// fixed sentence (never the exception text), one breadcrumb, and a refresh only when it was not a sign-out. A failed row action says so ONCE.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { STORE_CLOSED_CONFIRM_LABEL } from '@/components/movements/StoreClosedRevertDialog'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  approve: vi.fn(),
  cancel: vi.fn(),
  unapprove: vi.fn(),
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
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => h.cancel(...a), unapproveRequest: (...a: unknown[]) => h.unapprove(...a) }))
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

const SECTION_OF = { pending: 0, flagged: 1, approved: 2 } as const
function mount(n = 1, status: keyof typeof SECTION_OF = 'pending') {
  const rows = Array.from({ length: n }, (_, i) => ({ ...ROW, id: `r${i + 1}`, status }))
  return render(
    <GuardRequestClient
      sections={[{ taxonomy: REQUEST_STATUS_TAXONOMY[SECTION_OF[status]], rows: rows as never[], totalRows: n, page: 1, perPage: 10 }]}
      metrics={[]} initialQ="" initialType={null} initialDetachment={null} perPage={10} sortRaw={null} canEdit
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.approve.mockReset(); h.bulk.mockReset(); h.cancel.mockReset(); h.unapprove.mockReset(); h.reassign.mockReset(); vi.clearAllMocks()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

/** An earlier REJECTED attempt with the server unreachable: the connection-lost toast is up and the online retry armed, so a refresh is owed. */
async function leaveARefreshOwed() {
  ping.setReachable(false)
  const owing = renderHook(() => useSafeRefresh())
  await act(async () => { await owing.result.current({ message: 'unsaved' }) })
  expect(toast.error).toHaveBeenCalledTimes(1)
  toast.error.mockClear()
  ping.setReachable(true)
}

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

describe('GuardRequestClient row main action: redirect and owed refresh', () => {
  // Failure caught: a server action that redirect()ed (the session ended mid-click) toasted "Update failed" over the page that was navigating away.
  it('a NEXT_REDIRECT rejection is quiet: no toast, no breadcrumb, no refresh', async () => {
    h.approve.mockRejectedValue(nextRedirect())
    mount(); fireEvent.click(approveBtn())
    await waitFor(() => expect(h.approve).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(toast.error).not.toHaveBeenCalled()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
  })

  // The row runner repaints after EVERY attempt, so a refresh an earlier rejected attempt left owed is covered by that one repaint, never doubled.
  it('a returned error shows ONE message and refreshes exactly once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.approve.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); fireEvent.click(approveBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server'))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledTimes(1)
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

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.cancel.mockResolvedValue({ ok: true })
    mount(); await pickFromMenu('Cancel')
    fireEvent.click(await dialogBtn('Cancel request'))
    await waitFor(() => expect(h.cancel).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error from the menu refreshes exactly once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.cancel.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); await pickFromMenu('Cancel')
    fireEvent.click(await dialogBtn('Cancel request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server'))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned error from the menu shows exactly ONE failure message', async () => {
    h.cancel.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); await pickFromMenu('Cancel')
    fireEvent.click(await dialogBtn('Cancel request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Denied by server')
  })
})

describe('GuardRequestClient approved row: Return to Pending', () => {
  // Failure caught: without the question, one click on an approved row rolled back a started movement with no warning.
  it('asks first with the rollback warning, then calls unapproveRequest once; dismissing calls nothing', async () => {
    h.unapprove.mockResolvedValue({ ok: true, data: { id: 'r1', rolledBack: true } })
    mount(1, 'approved')
    await pickFromMenu('Return to Pending')
    const dlg = await dialog()
    expect(dlg.textContent).toContain('started the movement') // the rollback warning of the approved case
    expect(h.unapprove).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(h.unapprove).not.toHaveBeenCalled()
    await pickFromMenu('Return to Pending')
    await dialog()
    fireEvent.click(await dialogBtn('Return to Pending'))
    await waitFor(() => expect(h.unapprove).toHaveBeenCalledTimes(1))
    expect(h.unapprove).toHaveBeenCalledWith(expect.objectContaining({ request_id: 'r1', reason: null }))
    await expectRefreshed(h.refresh, 1)
  })
})

describe('GuardRequestClient bulk actions', () => {
  // The four bar buttons: Approve runs at once; the others ask first in the page's own dialog (Send back needs a reason).
  // [bar label, dialog confirm button (null = no question), failure verb, breadcrumb name]
  const BULK = [
    ['Approve', null, 'Bulk approve', 'approve'],
    ['Send back for changes', 'Send back for changes', 'Bulk send back', 'flag'],
    ['Cancel', 'Cancel request', 'Bulk cancel', 'cancel'],
    ['Return to Pending', 'Return to Pending', 'Bulk return to Pending', 'unflag'],
  ] as const
  const LABELS = BULK.map((b) => [b[0]] as const)
  async function answer(confirm: string) {
    await dialog()
    const box = screen.queryByLabelText(/Reason/)
    if (box) fireEvent.change(box, { target: { value: 'because' } })
    fireEvent.click(await dialogBtn(confirm))
  }
  /** Select mode on, the rows ticked (one by its own tick, several by the section's select-all), the bar's button pressed and any question answered. */
  async function press(label: string, n = 1) {
    mount(n)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    if (n === 1) fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Juan Dela Cruz\u2019s Vacation Leave request' })[0])
    else fireEvent.click(screen.getByRole('checkbox', { name: `Select all ${n} on this page in Pending` }))
    fireEvent.click(await screen.findByRole('button', { name: label }))
    const confirm = BULK.find((b) => b[0] === label)![1]
    if (confirm) await answer(confirm === 'Cancel request' && n > 1 ? 'Cancel requests' : confirm)
  }

  it.each(LABELS)('%s ok: refreshes once through the probe', async (label) => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    await press(label)
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
    expect(h.bulk).toHaveBeenCalledWith(expect.objectContaining({ ids: ['r1'] }))
  })

  it.each(LABELS)('%s ok with the server unreachable: no router.refresh', async (label) => {
    ping.setReachable(false)
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    await press(label)
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each(BULK.filter((b) => b[1]))('%s asks first, then runs with the reason', async (label, confirm) => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Juan Dela Cruz\u2019s Vacation Leave request' })[0])
    fireEvent.click(await screen.findByRole('button', { name: label }))
    await dialog()
    expect(h.bulk).not.toHaveBeenCalled()
    await answer(confirm!)
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(1))
    expect(h.bulk).toHaveBeenCalledWith(expect.objectContaining({ reason: 'because' }))
  })

  // Failure caught: a ticked request approved on its own stayed in the selection, so the next bulk run carried it (and, once cancelled on its own,
  // turned every later bulk run into a partial failure).
  it('a ticked row whose own action is running leaves the selection: the next bulk run does not carry it', async () => {
    h.approve.mockReturnValue(new Promise(() => {})) // its write stays in flight
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    mount(2)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 2 on this page in Pending' }))
    fireEvent.click(approveBtn())
    await waitFor(() => expect(h.approve).toHaveBeenCalledTimes(1))
    const own = h.approve.mock.calls[0][0].request_id as string
    fireEvent.click(await screen.findByRole('button', { name: 'Send back for changes' }))
    await answer('Send back for changes')
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(1))
    expect(h.bulk.mock.calls[0][0].ids).toEqual([own === 'r1' ? 'r2' : 'r1'])
  })

  // Failure caught: the bulk Cancel dialog never mentioned the rollback of an approved request and spoke of "this request" while acting on several.
  it('a bulk cancel with an approved row carries the rollback wording; several rows word it in the plural', async () => {
    mount(3, 'approved')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 3 on this page in Approved' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    const dlg = await dialog()
    expect(dlg.textContent).toContain('Cancel 3 requests')
    expect(dlg.textContent).toContain('undo the approval')
    expect(within(dlg).getByRole('button', { name: 'Cancel requests' })).toBeTruthy()
  })

  // Failure caught: a request ticked on another page (the selection survives paging) was treated as not approved, so a bulk cancel hid the rollback warning.
  it('a bulk cancel with a ticked id that is not among the loaded rows carries the rollback wording', async () => {
    const { rerender } = mount(2)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 2 on this page in Pending' }))
    const rows = [{ ...ROW, id: 'r1' }] // r2 is now on another page
    rerender(
      <GuardRequestClient
        sections={[{ taxonomy: REQUEST_STATUS_TAXONOMY[0], rows: rows as never[], totalRows: 2, page: 2, perPage: 1 }]}
        metrics={[]} initialQ="" initialType={null} initialDetachment={null} perPage={1} sortRaw={null} canEdit
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect((await dialog()).textContent).toContain('undo the approval')
  })

  // Failure caught: one ticked request off the loaded page (status unknown) was worded flatly as approved, and its dialog dropped the "closed and cannot be reopened" warning.
  it('a bulk cancel with a single unknown-status id words the undo as conditional and still says it cannot be reopened', async () => {
    const { rerender } = mount(2)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 2 on this page in Pending' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 2 on this page in Pending' })) // clear both
    fireEvent.click(screen.getAllByRole('checkbox', { name: /^Select .* request$/ })[1]) // tick r2 only
    rerender(
      <GuardRequestClient
        sections={[{ taxonomy: REQUEST_STATUS_TAXONOMY[0], rows: [{ ...ROW, id: 'r1' }] as never[], totalRows: 2, page: 2, perPage: 1 }]}
        metrics={[]} initialQ="" initialType={null} initialDetachment={null} perPage={1} sortRaw={null} canEdit
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    const text = (await dialog()).textContent ?? ''
    expect(text).toContain('If this request is approved, the approval will be undone')
    expect(text).toContain('cannot be reopened')
    expect(text).not.toContain('This will undo the approval')
  })

  it('dismissing the question runs nothing and refreshes nothing', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Juan Dela Cruz\u2019s Vacation Leave request' })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await dialog()
    fireEvent.click(await dialogBtn('Keep request'))
    expect(h.bulk).not.toHaveBeenCalled()
    await expectNotRefreshed(h.refresh)
  })

  it.each(BULK)('%s REJECTED: a fixed sentence on the bar (never the exception text), one breadcrumb, one probed refresh', async (label, _c, verb, crumb) => {
    h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
    await press(label)
    expect(await screen.findByText(new RegExp(`^${verb} failed — check your connection and try again`))).toBeTruthy()
    expect(screen.queryByText(/Server Action/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', `guard-request:bulk-${crumb}`)
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('REJECTED with the server unreachable: the fixed sentence, no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
    await press('Approve')
    expect(await screen.findByText(/^Bulk approve failed — check your connection/)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('a signed-out rejection shows the signed-out note and does not refresh', async () => {
    h.bulk.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    await press('Approve')
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('a NEXT_REDIRECT rejection is quiet: no sentence, no breadcrumb, no refresh', async () => {
    h.bulk.mockRejectedValue(nextRedirect())
    await press('Approve')
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/failed/)).toBeNull()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error shows its text once and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ ok: false, error: 'Not allowed' })
    await press('Approve')
    expect(await screen.findAllByText('Not allowed')).toHaveLength(1)
    await expectNotRefreshed(h.refresh)
  })

  it('a partly failed run names the failures and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: false, error: 'Locked' }] })
    await press('Approve')
    expect(await screen.findByText('1 of 1 failed: Locked')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  describe('mixed results (3 selected)', () => {
    it.each(LABELS)('%s: one succeeded and two failed repaints once (the succeeded row changed) and still reports the failures', async (label) => {
      h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }, { ok: false, error: 'Locked' }, { ok: false, error: 'Locked' }] })
      await press(label, 3)
      expect(await screen.findByText('2 of 3 failed: Locked')).toBeTruthy()
      await expectRefreshed(h.refresh, 1)
      await settleProbes()
      expect(h.refresh).toHaveBeenCalledTimes(1)
    })

    it.each(LABELS)('%s: all three failed and nothing owed does not refresh', async (label) => {
      h.bulk.mockResolvedValue({ ok: true, results: [{ ok: false, error: 'Locked' }, { ok: false, error: 'Locked' }, { ok: false, error: 'Locked' }] })
      await press(label, 3)
      expect(await screen.findByText('3 of 3 failed: Locked')).toBeTruthy()
      await expectNotRefreshed(h.refresh)
    })
  })

  it('a returned error refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.bulk.mockResolvedValue({ ok: false, error: 'Not allowed' })
    await press('Approve')
    expect(await screen.findByText('Not allowed')).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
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
