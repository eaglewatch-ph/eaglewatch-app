import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

// h34 for the inline status widget: a REJECTED action (network drop / deploy / crash) may have landed, so it gets the fixed sentence (never the
// exception text), ONE action.rejected breadcrumb and ONE safe refresh. A returned error wrote nothing: its (already fixed) text,
// noteServerReached(), and a refresh only when an earlier rejected attempt still owes one.

const refresh = vi.fn()
const safeRefresh = vi.fn()
const noteServerReached = vi.fn()
const breadcrumb = vi.fn()
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
// `safeRefresh` stands for the hook's probe-then-refresh (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => noteServerReached() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const mocks = vi.hoisted(() => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(), flagMovement: vi.fn(),
  cancelMovement: vi.fn(), resubmitMovement: vi.fn(), withdrawMovement: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => mocks)

import MovementStatusActions from '../MovementStatusActions'
import { GM_PARKED_NEEDS_REVIEW } from '@/lib/movements/bulk-runner'

const MAYBE = 'That change failed — check your connection and try again. It may already be saved.'
const WITHDRAW_MAYBE = 'Withdraw failed — check your connection and try again. It may already be withdrawn.'

beforeEach(() => { noteServerReached.mockReturnValue(false) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

const renderPending = () => render(<MovementStatusActions rowId="m1" status="pending" movementType="on_leave" />)
const clickAcknowledge = () => fireEvent.click(screen.getByRole('button', { name: /acknowledge/i }))

describe('MovementStatusActions — rejected and returned results', () => {
  it('REJECTS: the fixed sentence (never the exception text), ONE action.rejected breadcrumb, exactly one safe refresh, no bare router.refresh, buttons usable again', async () => {
    mocks.acknowledgeMovement.mockRejectedValue(new Error('secret_sql_text: connection reset'))
    renderPending()
    clickAcknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/secret_sql_text|connection reset/))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'movements:status-actions')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: /acknowledge/i }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('REJECTS with a NEXT_REDIRECT: quiet (no toast, no breadcrumb, no refresh)', async () => {
    mocks.acknowledgeMovement.mockRejectedValue(nextRedirect())
    renderPending()
    clickAcknowledge()
    await waitFor(() => expect(mocks.acknowledgeMovement).toHaveBeenCalledTimes(1))
    await waitFor(() => expect((screen.getByRole('button', { name: /acknowledge/i }) as HTMLButtonElement).disabled).toBe(false))
    expect(toast.error).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('returned error: its text, noteServerReached() called, no refresh when nothing is owed', async () => {
    mocks.acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Only admins can acknowledge.' })
    renderPending()
    clickAcknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only admins can acknowledge.'))
    expect(noteServerReached).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error after an earlier rejected attempt (a refresh is owed): runs exactly one safe refresh', async () => {
    noteServerReached.mockReturnValue(true)
    mocks.acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Only admins can acknowledge.' })
    renderPending()
    clickAcknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only admins can acknowledge.'))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('ok: one safe refresh, never a bare router.refresh', async () => {
    mocks.acknowledgeMovement.mockResolvedValue({ ok: true })
    renderPending()
    clickAcknowledge()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
  })

  // Catches the false success: confirmBorrowedMovement now answers ok + flaggedAsDuplicate when the funnel parked the loan behind an older twin,
  // and the widget toasted "Loan confirmed — guard moved to the borrowing detachment." for a row nothing was applied to.
  it.each([
    ['borrowed', 'on_duty_borrowed', /confirm borrowed/i, 'confirmBorrowedMovement', 'Loan confirmed'],
    ['acknowledged', 'on_leave', /acknowledge/i, 'acknowledgeMovement', 'Movement acknowledged'],
  ] as const)('ok but PARKED as a duplicate (%s): the parked message, never the success line', async (_to, type, name, fn, successText) => {
    mocks[fn].mockResolvedValue({ ok: true, appliedToStatus: false, flaggedAsDuplicate: true })
    render(<MovementStatusActions rowId="m1" status="pending" movementType={type} />)
    fireEvent.click(screen.getByRole('button', { name }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(GM_PARKED_NEEDS_REVIEW))
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringContaining(successText))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('withdraw REJECTS: the fixed sentence in the prompt (never the exception text), one breadcrumb, one safe refresh', async () => {
    mocks.withdrawMovement.mockRejectedValue(new Error('secret_sql_text'))
    render(<MovementStatusActions rowId="m1" status="flagged" movementType="on_leave" />)
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    fireEvent.change(screen.getByPlaceholderText(/Filed in error/), { target: { value: 'filed in error' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Withdraw' })[1])
    expect(await screen.findByText(WITHDRAW_MAYBE)).toBeTruthy()
    expect(screen.queryByText(/secret_sql_text/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'movements:status-actions-withdraw')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('approve-with-note REJECTS (discipline RBTD): the fixed sentence, one breadcrumb, one safe refresh', async () => {
    mocks.approveBackToDutyMovement.mockRejectedValue(new Error('secret_sql_text'))
    render(<MovementStatusActions rowId="m1" status="pending" movementType="request_back_to_duty" isDisciplineCase />)
    fireEvent.click(screen.getByRole('button', { name: /approve/i }))
    fireEvent.change(screen.getByPlaceholderText(/Reviewed with supervisor/), { target: { value: 'reviewed with supervisor' } })
    fireEvent.click(screen.getAllByRole('button', { name: /approve/i }).at(-1)!)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Approve failed — check your connection and try again. It may already be approved.'))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'movements:status-actions-approve')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })
})

// #2066: a signed-out rejection (the middleware's 401) shows the signed-out note and does NOT re-read (the page GET would redirect to /login).
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

describe('MovementStatusActions — rejected as signed out', () => {
  it('shows the signed-out note (not the connection sentence), one breadcrumb, and no refresh of either kind', async () => {
    mocks.acknowledgeMovement.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    renderPending()
    clickAcknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(toast.error).not.toHaveBeenCalledWith(MAYBE)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'movements:status-actions')
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: /acknowledge/i }) as HTMLButtonElement).disabled).toBe(false))
  })
})
