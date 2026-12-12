import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { RETURN_OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/return-borrowed'
import { REVERT_REASSIGN_REJECTED_MESSAGE } from '@/lib/guard-requests/revert-reassign-announce'

// X2 on "Return now" (3b-1 App-D3): the closed-home-store prompt gains "Reassign to an open store". Choosing it runs
// revertMovementAndReassign ONCE (never the plain confirmed retry), refreshes once through useSafeRefresh, and Escape / Back run nothing.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const safeRefresh = vi.fn()
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

const mocks = vi.hoisted(() => ({ returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn(), revertMovementAndReassign: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  returnBorrowedMovement: mocks.returnBorrowedMovement,
  extendBorrowedReturn: mocks.extendBorrowedReturn,
}))
vi.mock('@/lib/movements/revert-reassign-actions', () => ({ revertMovementAndReassign: mocks.revertMovementAndReassign }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: 'table', setView: vi.fn(), isPhone: false }) }))
vi.mock('@/lib/use-card-columns', () => ({
  useCardColumns: () => [2, vi.fn()],
  CARD_GRID_CLASS: { 1: '', 2: '', 3: '', 4: '' },
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/CoverageCell', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementRowActions', async () => (await import('@/__tests__/helpers/borrowed-row-actions-stub')).default)

import BorrowedView, { type BorrowedRow } from '../BorrowedView'

const ROW: BorrowedRow = {
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null,
}
const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Home Det', endDate: '2026-10-01', guardName: 'Juan Dela Cruz' }
const SENTENCE = 'Juan Dela Cruz would go back to Home Det, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'

const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
})
afterEach(() => { vi.clearAllMocks() })

async function openPrompt() {
  render(<BorrowedView rows={[ROW]} today="2026-10-05" filter="active" canEdit />)
  await click(screen.getByRole('button', { name: /Return now/ }))
  await dialog()
  await click(await dialogBtn('Return now'))
  await dialog()
}
async function pickStore() {
  fireEvent.click(await dialogBtn('Reassign to an open store'))
  fireEvent.click(await screen.findByText('pick Open Mall'))
  const btn = await dialogBtn('Put back and reassign')
  await waitFor(() => expect(btn).toBeEnabled())
  return btn
}

describe('BorrowedView Return now: "Reassign to an open store" (X2)', () => {
  it('is offered on the closed-store prompt', async () => {
    await openPrompt()
    expect(await dialogBtn('Reassign to an open store')).toBeEnabled()
  })

  it('a double click runs revertMovementAndReassign once, never the plain retry; then the success toast and ONE safe refresh', async () => {
    const slow = deferred<unknown>()
    mocks.revertMovementAndReassign.mockImplementation(() => slow.promise)
    await openPrompt()
    const btn = await pickStore()
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(await dialogBtn('Reassigning…')).toBeDisabled()
    slow.resolve({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.revertMovementAndReassign).toHaveBeenCalledTimes(1)
    expect(mocks.revertMovementAndReassign).toHaveBeenCalledWith({ movementId: 'm1', kind: 'return', detachmentId: 'd-open' })
    expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1) // only the first, unconfirmed Return now
    expect(toast.success).toHaveBeenCalledWith('Reverted and reassigned to Open Mall.')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a store-less outcome warns with a link and still refreshes (the revert stands)', async () => {
    mocks.revertMovementAndReassign.mockResolvedValue({
      ok: true, outcome: 'store_less', message: 'Reverted; the guard has no store yet: the assignment order to Open Mall could not be filed.',
      link: { label: 'Open the list', href: '/dashboard/admin/anomalies/active-guards-no-store' },
    })
    await openPrompt()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('has no store yet'), expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) })))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('a refused step (a) shows its error and does not refresh', async () => {
    mocks.revertMovementAndReassign.mockResolvedValue({ ok: false, error: 'That store is not open. Pick an open store.' })
    await openPrompt()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That store is not open. Pick an open store.', expect.anything()))
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('R4-F1: a lost step (a) reply says the guard may be store-less, leaves ONE breadcrumb and repaints ONCE', async () => {
    mocks.revertMovementAndReassign.mockResolvedValue({ ok: false, error: 'We could not confirm the return.', outcomeUnknown: true })
    await openPrompt()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('reassignment was not made'), expect.anything()))
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'revert-reassign:outcome-unknown')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('R5-F1 / R6-F1: a REJECTED reassign call toasts the reassign wording (persistent), no return-only row text, ONE breadcrumb, ONE safe refresh', async () => {
    mocks.revertMovementAndReassign.mockRejectedValue(new Error('network down secret_sql_text'))
    await openPrompt()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REVERT_REASSIGN_REJECTED_MESSAGE, { duration: 10000 }))
    expect(REVERT_REASSIGN_REJECTED_MESSAGE).toMatch(/reassignment may not have been made/)
    expect(toast.error).toHaveBeenCalledTimes(1) // not also the hook's own toast
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toMatch(/secret_sql_text|network down/)
    expect(screen.queryByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'borrowed:return')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('R5-F1: a NEXT_REDIRECT from the reassign call is ignored: no row text, no breadcrumb, no refresh', async () => {
    mocks.revertMovementAndReassign.mockRejectedValue(nextRedirect())
    await openPrompt()
    fireEvent.click(await pickStore())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeNull()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('Escape is inert while running; Back, then Escape, runs nothing', async () => {
    const u = userEvent.setup()
    const slow = deferred<unknown>()
    mocks.revertMovementAndReassign.mockImplementation(() => slow.promise)
    await openPrompt()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await dialogBtn('Back'))
    expect(await dialog()).toHaveTextContent('Put the guard back without a store?')
    expect(mocks.revertMovementAndReassign).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const btn = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    await dialogBtn('Reassigning…')
    await u.keyboard('{Escape}')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    slow.resolve({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('Escape on the choose step runs nothing', async () => {
    const u = userEvent.setup()
    await openPrompt()
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.revertMovementAndReassign).not.toHaveBeenCalled()
    expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1)
    expect(safeRefresh).not.toHaveBeenCalled()
  })
})
