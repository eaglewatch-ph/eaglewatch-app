import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const mocks = vi.hoisted(() => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(), flagMovement: vi.fn(),
  cancelMovement: vi.fn(), resubmitMovement: vi.fn(), withdrawMovement: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => mocks)

import MovementStatusActions from '../MovementStatusActions'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const FOLLOW = 'Juan was restored without a store — reassign them.'

beforeEach(() => { stubPing(); window.prompt = vi.fn(() => '') }) // refreshes go through useSafeRefresh (probe, then refresh)
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('MovementStatusActions — closed store', () => {
  it('cancel: refusal opens the prompt (no error toast); confirm retries with the flag, then success + followUp warning', async () => {
    mocks.cancelMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, revertedToPriorState: true, followUp: FOLLOW, restoredWithoutStore: true })
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(SENTENCE)
    expect(toast.error).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(mocks.cancelMovement).toHaveBeenCalledTimes(2))
    expect(mocks.cancelMovement.mock.calls[1][0]).toMatchObject({ id: 'm1', fromStatus: 'acknowledged', confirmClosedStore: true })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.anything()))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('cancel: dismissing the prompt runs nothing more', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.cancelMovement).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a non-confirmable refusal is a long error toast and no prompt', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: false, error: 'Ask an admin to restore it.', storeClosed: { ...closed, canConfirm: false } })
    render(<MovementStatusActions rowId="m1" status="acknowledged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Ask an admin to restore it.', { duration: 10000 }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('withdraw of a flagged row: prompt on refusal, retry carries the flag', async () => {
    mocks.withdrawMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, followUp: FOLLOW, restoredWithoutStore: true })
    render(<MovementStatusActions rowId="m1" status="flagged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    fireEvent.change(screen.getByPlaceholderText(/Filed in error/), { target: { value: 'filed in error' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Withdraw' })[1])
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(mocks.withdrawMovement).toHaveBeenCalledTimes(2))
    expect(mocks.withdrawMovement.mock.calls[1][0]).toEqual({ id: 'm1', reason: 'filed in error', confirmClosedStore: true })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.anything()))
  })
})
