import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

// "Return now" on a loan whose home store has since closed: the server refuses first (nothing written); an admin gets the
// shared prompt, and only its confirm retries with confirmClosedStore='true' in the FormData.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const safeRefresh = vi.fn()
const breadcrumb = vi.fn()
// h34: the recovery refresh after a rejected Return is the hook's safe refresh; `safeRefresh` stands for it (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const mocks = vi.hoisted(() => ({ returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  returnBorrowedMovement: mocks.returnBorrowedMovement,
  extendBorrowedReturn: mocks.extendBorrowedReturn,
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: 'table', setView: vi.fn(), isPhone: false }) }))
vi.mock('@/lib/use-card-columns', () => ({
  useCardColumns: () => [2, vi.fn()],
  CARD_GRID_CLASS: { 1: '', 2: '', 3: '', 4: '' },
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/CoverageCell', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementRowActions', async () => (await import('@/__tests__/helpers/borrowed-row-actions-stub')).default)

import BorrowedView, { type BorrowedRow } from '../BorrowedView'
import { RETURN_OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/return-borrowed'

const ROW: BorrowedRow = {
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null,
}
const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Home Det', endDate: '2026-10-01', guardName: 'Juan Dela Cruz' }
const SENTENCE = 'Juan Dela Cruz would go back to Home Det, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const FOLLOW = 'Juan Dela Cruz was restored without a store — reassign them.'

const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
const fdOf = (call: number) => mocks.returnBorrowedMovement.mock.calls[call][0] as FormData

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.clearAllMocks() })

async function openReturnConfirm() {
  render(<BorrowedView rows={[ROW]} today="2026-10-05" filter="active" canEdit />)
  await click(screen.getByRole('button', { name: /Return now/ }))
  await dialog()
  await click(await dialogBtn('Return now'))
}

describe('BorrowedView Return now — closed home store', () => {
  it('refusal: the Return dialog gives way to ONE prompt; no error message, no refresh, no flag sent', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    await openReturnConfirm()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Put the guard back without a store?')
    expect(dlg).toHaveTextContent(SENTENCE)
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(fdOf(0).get('confirmClosedStore')).toBeNull()
  })

  it('confirm retries with confirmClosedStore=true, then success toast, followUp warning, one repaint', async () => {
    mocks.returnBorrowedMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, followUp: FOLLOW, restoredWithoutStore: true })
    await openReturnConfirm()
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(2))
    expect(fdOf(1).get('movementId')).toBe('m1')
    expect(fdOf(1).get('confirmClosedStore')).toBe('true')
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) })))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('R3-F2: the CONFIRMED retry rejects (the return may have committed, the reply was lost): the fixed unknown text in the row, ONE action.rejected breadcrumb, ONE safe refresh, no raw text, no second toast from the prompt hook', async () => {
    mocks.returnBorrowedMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockRejectedValueOnce(new Error('network down secret_sql_text'))
    await openReturnConfirm()
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(2))
    expect(fdOf(1).get('confirmClosedStore')).toBe('true')
    expect(await screen.findByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeTruthy()
    await waitFor(() => {
      expect(breadcrumb).toHaveBeenCalledTimes(1)
      expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'borrowed:return')
      expect(safeRefresh).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByText(/secret_sql_text|network down/)).toBeNull()
    expect(toast.error).not.toHaveBeenCalled() // the prompt hook's own catch toast never fires: the closure owns the rejection
    expect(refresh).not.toHaveBeenCalled() // never a bare router.refresh() (h34)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a confirmed retry that rejects with NEXT_REDIRECT: no text, no breadcrumb, no refresh', async () => {
    mocks.returnBorrowedMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockRejectedValueOnce(nextRedirect())
    await openReturnConfirm()
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('dismissing the prompt sends nothing more', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    await openReturnConfirm()
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1)
  })

  it('a non-confirmable refusal is one long toast, no prompt', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: 'Ask an admin to restore it.', storeClosed: { ...closed, canConfirm: false } })
    await openReturnConfirm()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Ask an admin to restore it.', { duration: 10000 }))
    expect(screen.queryByText('Put the guard back without a store?')).toBeNull()
  })
})
