import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SAFE_CANCEL_STALE_MESSAGE, SAFE_CANCEL_UNKNOWN_MESSAGE } from '@/lib/movements/safe-cancel-messages'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

// Borrowed Guards, PR 4b Task 12: beside the two-loans notice, the ONE row whose cancel is provably safe (row.safeCancel) gets a
// "Cancel this loan" button that opens a confirm dialog naming what will happen. The other row of the pair shows only the notice. A
// thrown action (the cancel may have landed): the fixed unknown text, ONE action.rejected breadcrumb and ONE repaint, together (h34).

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const safeRefresh = vi.fn()
const breadcrumb = vi.fn()
// h34: the recovery refresh after a rejected action is the hook's safe refresh; `safeRefresh` stands for it (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const mocks = vi.hoisted(() => ({ returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn(), cancelLoanSafely: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  returnBorrowedMovement: mocks.returnBorrowedMovement,
  extendBorrowedReturn: mocks.extendBorrowedReturn,
  cancelLoanSafely: mocks.cancelLoanSafely,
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

const row = (over: Partial<BorrowedRow>): BorrowedRow => ({
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 2, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null, safeCancel: null, ...over,
})
const OLDER = row({ id: 'm1' })
const NEWER = row({ id: 'm2', safeCancel: { movementId: 'm2', atName: 'Site A', homeName: 'Home Det' } })
const TEXT = 'Juan Dela Cruz goes back to their other active loan at Site A. You can then return that loan with Return now, which sends them back to Home Det.'

const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
const view = (rows: BorrowedRow[]) => render(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
const triggers = () => screen.queryAllByRole('button', { name: 'Cancel this loan' }) as HTMLButtonElement[]
async function openDialog(rows = [OLDER, NEWER]) {
  view(rows)
  await click(triggers()[0])
  return dialog()
}

let consoleErr: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  consoleErr = vi.spyOn(console, 'error')
  vi.clearAllMocks()
  mocks.cancelLoanSafely.mockResolvedValue({ ok: true })
})
afterEach(() => {
  const noise = consoleErr.mock.calls.filter((c: unknown[]) => /not wrapped in act/.test(String(c[0])))
  consoleErr.mockRestore()
  expect(noise).toEqual([])
})

describe('where the button shows', () => {
  it('only on the row whose safeCancel is set; the other row of the pair shows only the notice; Return stays disabled on both', () => {
    view([OLDER, NEWER])
    expect(triggers()).toHaveLength(1)
    expect(screen.getAllByText(/This guard has two active loans/)).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: /Return now/ }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true)
    // The cancel button sits with the NEWER row's notice, not the older row's.
    const notice = screen.getAllByText(/This guard has two active loans/)[1].closest('p')!
    expect(notice.parentElement!.contains(triggers()[0])).toBe(true)
  })

  it('no button without safeCancel (a lone loan, three loans, a failed read), and none on a returned row', () => {
    view([OLDER, row({ id: 'm3', openLoanCount: 1 }), row({ id: 'm4', returnedAt: '2026-10-02T00:00:00Z', safeCancel: { movementId: 'm4', atName: null, homeName: null } })])
    expect(triggers()).toHaveLength(0)
  })
})

describe('a view-only deployment admin (canEdit false, #1916)', () => {
  it('sees no Return now, no Extend and no Cancel this loan on an active pair, but keeps the two-loans notice', () => {
    render(<BorrowedView rows={[OLDER, NEWER, row({ id: 'm3', openLoanCount: 1 })]} today="2026-10-05" filter="active" canEdit={false} />)
    expect(screen.queryAllByRole('button', { name: /Return now/ })).toHaveLength(0)
    expect(screen.queryAllByRole('button', { name: /Extend/ })).toHaveLength(0)
    expect(triggers()).toHaveLength(0)
    expect(screen.getAllByText(/This guard has two active loans/)).toHaveLength(2)
  })

  it('control: the same rows with canEdit show all three', () => {
    view([OLDER, NEWER, row({ id: 'm3', openLoanCount: 1 })])
    expect(screen.getAllByRole('button', { name: /Return now/ })).toHaveLength(3)
    expect(screen.getAllByRole('button', { name: /Extend/ })).toHaveLength(3)
    expect(triggers()).toHaveLength(1)
  })
})

describe('the confirm dialog', () => {
  it('title, description, confirm and pending labels are exact (with the names)', async () => {
    const d = await openDialog()
    expect(d).toHaveTextContent('Cancel this loan?')
    expect(d).toHaveTextContent(TEXT)
    expect(await dialogBtn('Cancel loan')).toBeTruthy()
  })

  it('without names: its site / their home detachment', async () => {
    const d = await openDialog([OLDER, row({ id: 'm2', safeCancel: { movementId: 'm2', atName: null, homeName: null } })])
    expect(d).toHaveTextContent('Juan Dela Cruz goes back to their other active loan at its site. You can then return that loan with Return now, which sends them back to their home detachment.')
  })

  it('confirm calls the action once with the loan id and repaints once', async () => {
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(mocks.cancelLoanSafely).toHaveBeenCalledTimes(1)
    expect(mocks.cancelLoanSafely).toHaveBeenCalledWith({ movementId: 'm2' })
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a double click on the confirm button reaches the action once; the pending label shows meanwhile', async () => {
    const d = deferred<{ ok: true }>()
    mocks.cancelLoanSafely.mockReturnValue(d.promise)
    await openDialog()
    const btn = await dialogBtn('Cancel loan')
    await act(async () => { fireEvent.click(btn); fireEvent.click(btn) })
    expect(mocks.cancelLoanSafely).toHaveBeenCalledTimes(1)
    expect(await dialogBtn('Cancelling…')).toBeTruthy()
    await act(async () => { d.resolve({ ok: true }) })
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('{ ok: false }: the fixed error text in the row, no repaint, no breadcrumb', async () => {
    mocks.cancelLoanSafely.mockResolvedValue({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    expect(await screen.findByText(SAFE_CANCEL_STALE_MESSAGE)).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('{ ok: false, outcomeUnknown }: the unknown text in the row and ONE repaint (the cancel may have landed)', async () => {
    mocks.cancelLoanSafely.mockResolvedValue({ ok: false, error: SAFE_CANCEL_UNKNOWN_MESSAGE, outcomeUnknown: true })
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    expect(await screen.findByText(SAFE_CANCEL_UNKNOWN_MESSAGE)).toBeTruthy()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('a THROWN action: the unknown text (never the exception text), ONE action.rejected breadcrumb and ONE repaint, asserted together', async () => {
    mocks.cancelLoanSafely.mockRejectedValue(new Error('network down secret_sql_text'))
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    expect(await screen.findByText(SAFE_CANCEL_UNKNOWN_MESSAGE)).toBeTruthy()
    await waitFor(() => {
      expect(breadcrumb).toHaveBeenCalledTimes(1)
      expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'borrowed:cancel-loan')
      expect(safeRefresh).toHaveBeenCalledTimes(1)
    })
    expect(refresh).not.toHaveBeenCalled() // never a bare router.refresh() (h34)
    expect(screen.queryByText(/secret_sql_text|network down/)).toBeNull()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(triggers()[0].disabled).toBe(false))
  })

  it('a THROWN signed-out rejection: the signed-out note, never the unknown-outcome text, and no repaint', async () => {
    mocks.cancelLoanSafely.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect(screen.queryByText(SAFE_CANCEL_UNKNOWN_MESSAGE)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('a thrown NEXT_REDIRECT: no text, no breadcrumb, no repaint', async () => {
    mocks.cancelLoanSafely.mockRejectedValue(nextRedirect())
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    await waitFor(() => expect(mocks.cancelLoanSafely).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText(SAFE_CANCEL_UNKNOWN_MESSAGE)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
  })
})

describe('the older loan\'s store has since closed (R3-F1: no restore-without-a-store confirm on a safe cancel)', () => {
  const SENTENCE = 'Juan Dela Cruz would go back to Site A, which closed on October 1, 2026, so the loan was not cancelled. Reopen the store first, then cancel this loan again.'

  it('the refusal is a plain error in the row: the sentence, no prompt, no second call, no repaint, no breadcrumb', async () => {
    mocks.cancelLoanSafely.mockResolvedValue({ ok: false, error: SENTENCE })
    await openDialog()
    await click(await dialogBtn('Cancel loan'))
    expect(await screen.findByText(SENTENCE)).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull()) // the cancel dialog closed and nothing took its place
    expect(screen.queryByText('Put the guard back without a store?')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Restore without a store' })).toBeNull()
    expect(mocks.cancelLoanSafely).toHaveBeenCalledTimes(1)
    expect(mocks.cancelLoanSafely).toHaveBeenCalledWith({ movementId: 'm2' })
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
})
