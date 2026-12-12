import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// "Reassign to an open store" end to end on the status widget (the edit panel's Cancel / Withdraw): the cancel is refused because the guard's
// old store has closed, the admin picks the third choice and an open store, revertMovementAndReassign runs ONCE with the row, the kind and the
// store, the toast is the server's sentence, and the page refreshes once through useSafeRefresh. Also: a restored status an Assignment Order
// cannot take (R1-F3) never offers the choice.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const safeRefresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

const mocks = vi.hoisted(() => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(), flagMovement: vi.fn(),
  cancelMovement: vi.fn(), resubmitMovement: vi.fn(), withdrawMovement: vi.fn(), revertMovementAndReassign: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: mocks.acknowledgeMovement, approveBackToDutyMovement: mocks.approveBackToDutyMovement,
  confirmBorrowedMovement: mocks.confirmBorrowedMovement, flagMovement: mocks.flagMovement,
  cancelMovement: mocks.cancelMovement, resubmitMovement: mocks.resubmitMovement, withdrawMovement: mocks.withdrawMovement,
}))
vi.mock('@/lib/movements/revert-reassign-actions', () => ({ revertMovementAndReassign: (...a: unknown[]) => mocks.revertMovementAndReassign(...a) }))

import MovementStatusActions from '../MovementStatusActions'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const DONE = { ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' }

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { window.prompt = vi.fn(() => '') })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('MovementStatusActions: "Reassign to an open store"', () => {
  it('cancel -> closed-store prompt -> Reassign -> pick a store -> Put back and reassign: ONE revertMovementAndReassign, the server sentence, ONE safe refresh, no plain retry', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    mocks.revertMovementAndReassign.mockResolvedValue(DONE)
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(await dialog()).toHaveTextContent(SENTENCE)
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const go = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(go).toBeEnabled())
    fireEvent.click(go)
    await waitFor(() => expect(mocks.revertMovementAndReassign).toHaveBeenCalledTimes(1))
    expect(mocks.revertMovementAndReassign).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'm1', kind: 'cancel', fromStatus: 'acknowledged', detachmentId: 'd-open' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Reverted and reassigned to Open Mall.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.cancelMovement).toHaveBeenCalledTimes(1) // only the original, unconfirmed call
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('a conflict answer (the guard changed since the undo) is shown as the server\'s warning, with its link, and the page still refreshes', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    mocks.revertMovementAndReassign.mockResolvedValue({
      ok: true, outcome: 'guard_changed', message: 'Reverted, but the guard changed since the undo (a store was set or their status changed), so nothing was reassigned. Open the guard to reassign them.',
      link: { label: 'Open the guard', href: '/dashboard/admin/human-resources/employees/g-1' },
    })
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await dialog()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const go = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(go).toBeEnabled())
    fireEvent.click(go)
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('the guard changed since the undo'), expect.objectContaining({ action: expect.objectContaining({ label: 'Open the guard' }) })))
    expect(toast.success).not.toHaveBeenCalled()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('R2-F1: step (a)\'s other warning (RBTD not reversed) is toasted next to the "reassigned" success, and next to a conflict answer', async () => {
    const RBTD = 'The assignment order was cancelled but its linked back-to-duty request could not be reversed.'
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    mocks.revertMovementAndReassign.mockResolvedValue({ ...DONE, revertWarning: RBTD })
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await dialog()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const go = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(go).toBeEnabled())
    fireEvent.click(go)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Reverted and reassigned to Open Mall.'))
    expect(toast.warning).toHaveBeenCalledWith(RBTD, expect.anything())
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('R2-F1: with no step (a) warning, no extra warning toast is shown', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    mocks.revertMovementAndReassign.mockResolvedValue(DONE)
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await dialog()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const go = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(go).toBeEnabled())
    fireEvent.click(go)
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('R1-F3: the undo would restore a suspended guard: the prompt has no Reassign choice', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: { ...closed, restoredStatus: 'suspended' } })
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await dialog()
    expect(await dialogBtn('Restore without a store')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reassign to an open store' })).toBeNull()
  })
})
