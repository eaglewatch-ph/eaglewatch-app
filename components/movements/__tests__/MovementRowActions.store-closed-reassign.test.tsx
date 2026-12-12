import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { REVERT_REASSIGN_REJECTED_MESSAGE } from '@/lib/guard-requests/revert-reassign-announce'
import { deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

// X2 on the Guard Movement row menu (3b-1 App-D3), the path GuardMovementClient's rows take: the closed-store prompt gains
// "Reassign to an open store" for a cancel / back-to-pending / withdraw, runs revertMovementAndReassign once, refreshes once through
// useSafeRefresh, and survives the optimistic queue unmounting the row before the refusal arrives.
// useSafeRefresh is the REAL one (only the router and the reachability probe are faked): a safe refresh = one probe (fetch) then one
// router.refresh. A mocked refresh function hid a real bug: the repaint ran on the row's own instance, which an unmounted row drops.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const { refresh, fetchMock } = vi.hoisted(() => ({ refresh: vi.fn(), fetchMock: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

const cancelMovement = vi.fn()
const resubmitMovement = vi.fn()
const revertMovementAndReassign = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: (...a: unknown[]) => cancelMovement(...a),
  resubmitMovement: (...a: unknown[]) => resubmitMovement(...a), deleteMovementReport: vi.fn(),
}))
vi.mock('@/lib/movements/revert-reassign-actions', () => ({ revertMovementAndReassign: (...a: unknown[]) => revertMovementAndReassign(...a) }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))

import MovementRowActions from '../MovementRowActions'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'
import { StoreClosedPromptProvider, useStoreClosedPrompt } from '../StoreClosedRevertDialog'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const DONE = { ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' }

const Acked = () => (
  <MovementRowActions movementId="m3" movementType="on_leave" reviewStatus="acknowledged" tab="queue" canEdit isSuperAdmin guardName="Juan" />
)

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { fetchMock.mockReset(); fetchMock.mockResolvedValue({ ok: true }); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

/** Exactly one safe refresh ran: one probe, then one router.refresh (a bare router.refresh() would skip the probe). */
async function expectOneSafeRepaint() {
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(fetchMock).toHaveBeenCalledTimes(1)
}
function expectNoRepaint() {
  expect(fetchMock).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
}

async function pick(name: RegExp) {
  const u = userEvent.setup()
  await u.click(screen.getByRole('button', { name: 'Juan — on leave actions' }))
  await u.click(await screen.findByRole('menuitem', { name }))
}
async function cancelThenConfirmReason() {
  await pick(/cancel/i)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
}
async function pickStore() {
  fireEvent.click(await dialogBtn('Reassign to an open store'))
  fireEvent.click(await screen.findByText('pick Open Mall'))
  const btn = await dialogBtn('Put back and reassign')
  await waitFor(() => expect(btn).toBeEnabled())
  return btn
}

describe('MovementRowActions: "Reassign to an open store" (X2)', () => {
  it('cancel: offered on the prompt; a double click runs revertMovementAndReassign ONCE with the row, the reason and the store; ONE safe refresh, no bare refresh, no plain retry', async () => {
    const slow = deferred<unknown>()
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    revertMovementAndReassign.mockImplementation(() => slow.promise)
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await cancelThenConfirmReason()
    await dialog()
    const btn = await pickStore()
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(await dialogBtn('Reassigning…')).toBeDisabled()
    slow.resolve(DONE)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revertMovementAndReassign).toHaveBeenCalledTimes(1)
    expect(revertMovementAndReassign).toHaveBeenCalledWith({ movementId: 'm3', kind: 'cancel', fromStatus: 'acknowledged', reason: null, detachmentId: 'd-open' })
    expect(cancelMovement).toHaveBeenCalledTimes(1) // the original, unconfirmed call only
    expect(toast.success).toHaveBeenCalledWith('Reverted and reassigned to Open Mall.')
    await expectOneSafeRepaint()
  })

  it('back to pending (acknowledged): the same choice, kind resubmit', async () => {
    resubmitMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    revertMovementAndReassign.mockResolvedValue(DONE)
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await pick(/pending/i)
    await dialog()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(revertMovementAndReassign).toHaveBeenCalledTimes(1))
    expect(revertMovementAndReassign).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'm3', kind: 'resubmit', fromStatus: 'acknowledged', detachmentId: 'd-open' }))
  })

  it('R5-F1: a REJECTED reassign call gets the reassign recovery from the prompt runner: the reassign-wording toast (no exception text), ONE breadcrumb, ONE safe refresh', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    revertMovementAndReassign.mockRejectedValue(new Error('network down secret_sql_text'))
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(REVERT_REASSIGN_REJECTED_MESSAGE, { duration: 10000 })
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toMatch(/secret_sql_text|network down/)
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'movements:store-closed-restore')
    await expectOneSafeRepaint()
  })

  it('R5-F1: a NEXT_REDIRECT from the reassign call is ignored: no toast, no breadcrumb, no refresh', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    revertMovementAndReassign.mockRejectedValue(nextRedirect())
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expectNoRepaint()
  })

  it('Back and Escape run nothing; Cancel on the choose step runs nothing', async () => {
    const u = userEvent.setup()
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await dialogBtn('Back'))
    expect(await dialog()).toHaveTextContent('Put the guard back without a store?')
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revertMovementAndReassign).not.toHaveBeenCalled()
    expect(cancelMovement).toHaveBeenCalledTimes(1)
    expectNoRepaint()
  })

  it('a non-confirmable refusal (supervisor) offers no dialog, so no reassign', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: 'Ask an admin to restore it.', storeClosed: { ...closed, canConfirm: false } })
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await cancelThenConfirmReason()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(revertMovementAndReassign).not.toHaveBeenCalled()
  })

  // The optimistic Guard Movement queue pulls the row out the moment an action starts, so the row is gone when the refusal arrives AND when
  // the reassign settles. The repaint must come from the surviving prompt owner (real useSafeRefresh drops an unmounted instance's refresh).
  function mountQueue() {
    let resolveFirst: (v: unknown) => void = () => {}
    cancelMovement.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))
    function Queue({ showRow }: { showRow: boolean }) {
      const owner = useStoreClosedPrompt()
      return (<StoreClosedPromptProvider value={owner}>{showRow ? <Acked /> : null}{owner.dialog}</StoreClosedPromptProvider>)
    }
    const view = render(<Queue showRow />)
    return { unmountRow: () => view.rerender(<Queue showRow={false} />), refuse: () => resolveFirst({ ok: false, error: SENTENCE, storeClosed: closed }) }
  }

  it('the row is unmounted before the refusal arrives (optimistic queue): the owner still offers the choice, runs it, and repaints ONCE when it succeeds', async () => {
    revertMovementAndReassign.mockResolvedValue(DONE)
    const q = mountQueue()
    await cancelThenConfirmReason()
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(1))
    q.unmountRow()
    q.refuse()
    await dialog()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(revertMovementAndReassign).toHaveBeenCalledTimes(1))
    expect(revertMovementAndReassign).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'm3', kind: 'cancel', detachmentId: 'd-open' }))
    await expectOneSafeRepaint()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('the row is unmounted before the reassign is REJECTED: still ONE breadcrumb, the fixed text and ONE safe repaint', async () => {
    const slow = deferred<unknown>()
    revertMovementAndReassign.mockImplementation(() => slow.promise)
    const q = mountQueue()
    await cancelThenConfirmReason()
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(1))
    q.unmountRow()
    q.refuse()
    await dialog()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(revertMovementAndReassign).toHaveBeenCalledTimes(1))
    slow.reject(new Error('network down secret_sql_text'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(REVERT_REASSIGN_REJECTED_MESSAGE, { duration: 10000 })
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    await expectOneSafeRepaint()
  })
  // #2435: the licence reason was baked into the retried `call`, so the Reassign closure never saw it and asked the editor for the reason a second time.
  it('#2435: licence reason given, then the store is closed, then Reassign: the reassign carries the reason and no second licence box opens', async () => {
    cancelMovement
      .mockResolvedValueOnce({ ok: false, error: 'Licence expired on 5 Mar 2026', licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true, unprovable: false } })
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
    revertMovementAndReassign.mockResolvedValue(DONE)
    render(<QueueOptimisticProvider><Acked /></QueueOptimisticProvider>)
    await cancelThenConfirmReason()
    fireEvent.change(await screen.findByLabelText('Reason for override'), { target: { value: 'approved by ops' } })
    fireEvent.click(await dialogBtn('Complete with this reason'))
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(2))
    expect(cancelMovement.mock.calls[1][0]).toMatchObject({ licenceOverrideReason: 'approved by ops' })
    await dialog()
    // The store prompt replaced the licence box through a queue advance: it ignores input for QUEUE_ADVANCE_SETTLE_MS.
    await waitFor(async () => expect(await dialogBtn('Reassign to an open store')).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 2500 })
    fireEvent.click(await pickStore())
    await waitFor(() => expect(revertMovementAndReassign).toHaveBeenCalledTimes(1))
    expect(revertMovementAndReassign).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cancel', detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' }))
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
  })
})
