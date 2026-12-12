import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RETURN_OUTCOME_UNKNOWN_MESSAGE, RETURN_TWO_LOANS_MESSAGE, STAMPED_NOTICE } from '@/lib/movements/return-borrowed'

// Borrowed Guards, PR 4b: a guard with two or more OPEN loans cannot be returned with "Return now" (D2): the row says so BEFORE the click
// and the button is disabled with the same sentence; a stale page that clicks anyway gets the server's counted sentence. A `stamped`
// return (the loan closed, the guard NOT moved) is shown on the row; a plain `returned` shows nothing (O24).

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const safeRefresh = vi.fn()
// h34: the recovery refresh after a rejected Return is the hook's safe refresh; `safeRefresh` stands for it (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const mocks = vi.hoisted(() => ({ returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  returnBorrowedMovement: mocks.returnBorrowedMovement,
  extendBorrowedReturn: mocks.extendBorrowedReturn,
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
let viewMode: 'table' | 'cards' = 'table'
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: viewMode, setView: vi.fn(), isPhone: false }) }))
vi.mock('@/lib/use-card-columns', () => ({
  useCardColumns: () => [2, vi.fn()],
  CARD_GRID_CLASS: { 1: '', 2: '', 3: '', 4: '' },
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/CoverageCell', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementRowActions', async () => (await import('@/__tests__/helpers/borrowed-row-actions-stub')).default)

import BorrowedView, { type BorrowedRow } from '../BorrowedView'

const row = (over: Partial<BorrowedRow>): BorrowedRow => ({
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null, ...over,
})
const THREE = 'This guard has 3 active loans. Cancel the wrong ones, then return the last one.'

const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
const view = (rows: BorrowedRow[]) => render(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
const returnButtons = () => screen.getAllByRole('button', { name: /Return now/ }) as HTMLButtonElement[]
async function confirmReturn(index = 0) {
  await click(returnButtons()[index])
  await dialog()
  await click(await dialogBtn('Return now'))
}

beforeEach(() => {
  vi.clearAllMocks()
  viewMode = 'table'
  mocks.returnBorrowedMovement.mockResolvedValue({ ok: true })
})
afterEach(() => { vi.clearAllMocks() })

describe('the two-loans notice (D2) before the click', () => {
  it('two active rows of one guard: the owner sentence on each row and the Return button disabled with the same title', () => {
    view([row({ id: 'm1', openLoanCount: 2 }), row({ id: 'm2', openLoanCount: 2 })])
    expect(RETURN_TWO_LOANS_MESSAGE).toBe('This guard has two active loans. Cancel the wrong one, then return the other.')
    expect(screen.getAllByText(RETURN_TWO_LOANS_MESSAGE)).toHaveLength(2)
    for (const b of returnButtons()) {
      expect(b).toBeDisabled()
      expect(b).toHaveAttribute('title', RETURN_TWO_LOANS_MESSAGE)
    }
  })

  // Catches: the two-loans block or the safe "Cancel this loan" lost when the buttons moved into the one-main-button layout (table row or phone card).
  it.each(['table', 'cards'] as const)('%s view: Return now stays disabled with the reason line, and "Cancel this loan" shows on the safe row', (mode) => {
    viewMode = mode
    view([
      row({ id: 'm1', openLoanCount: 2 }),
      row({ id: 'm2', openLoanCount: 2, safeCancel: { movementId: 'm2', atName: 'Site A', homeName: 'Home Det' } }),
    ])
    expect(screen.getAllByText(RETURN_TWO_LOANS_MESSAGE)).toHaveLength(2)
    expect(returnButtons()).toHaveLength(2)
    for (const b of returnButtons()) expect(b).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Cancel this loan' })).toHaveLength(1)
  })

  it('three active rows: the counted sentence with "3"', () => {
    view([row({ id: 'm1', openLoanCount: 3 }), row({ id: 'm2', openLoanCount: 3 }), row({ id: 'm3', openLoanCount: 3 })])
    expect(screen.getAllByText(THREE)).toHaveLength(3)
    for (const b of returnButtons()) {
      expect(b).toBeDisabled()
      expect(b).toHaveAttribute('title', THREE)
    }
    expect(screen.queryByText(RETURN_TWO_LOANS_MESSAGE)).toBeNull()
  })

  it('a guard with one loan has no notice and an enabled button', () => {
    view([row({ id: 'm1', openLoanCount: 1 })])
    expect(screen.queryByText(RETURN_TWO_LOANS_MESSAGE)).toBeNull()
    expect(returnButtons()[0]).toBeEnabled()
    expect(returnButtons()[0]).not.toHaveAttribute('title')
  })

  it('one active + one returned loan of the same guard: the page counts only the OPEN one, so no notice', () => {
    view([row({ id: 'm1', openLoanCount: 1 }), row({ id: 'm2', openLoanCount: 1, returnedAt: '2026-10-02T00:00:00Z' })])
    expect(screen.queryByText(RETURN_TWO_LOANS_MESSAGE)).toBeNull()
    expect(returnButtons()[0]).toBeEnabled()
  })

  it('a returned row never shows the notice even if its guard has two other open loans', () => {
    render(<BorrowedView rows={[row({ id: 'm9', openLoanCount: 2, returnedAt: '2026-10-02T00:00:00Z' })]} today="2026-10-05" filter="returned" canEdit />)
    expect(screen.queryByText(RETURN_TWO_LOANS_MESSAGE)).toBeNull()
  })
})

describe('the click paths', () => {
  it('a stale page (count 1) whose server refuses with open_loans 3 shows the counted sentence on the row, nothing repainted', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: THREE })
    view([row({})])
    await confirmReturn()
    expect(await screen.findByText(THREE)).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a thrown action shows the D1 sentence and repaints once', async () => {
    mocks.returnBorrowedMovement.mockRejectedValue(new Error('network down'))
    view([row({})])
    await confirmReturn()
    expect(await screen.findByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeTruthy()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('double-click on the trigger before the first press resolves reaches the action once', async () => {
    let release!: (v: unknown) => void
    mocks.returnBorrowedMovement.mockReturnValue(new Promise((r) => { release = r }))
    view([row({})])
    await click(returnButtons()[0])
    await dialog()
    const btn = await dialogBtn('Return now')
    await act(async () => { fireEvent.click(btn); fireEvent.click(btn) })
    expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1)
    await act(async () => { release({ ok: true }) })
  })
})

describe('stamped is not returned (O24)', () => {
  it('stamped: the row shows the fixed notice, a warning toast says so, and the page repaints once', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: true, notice: STAMPED_NOTICE })
    view([row({})])
    await confirmReturn()
    expect(STAMPED_NOTICE).toBe('Loan closed. The guard was not moved: check their placement.')
    expect(await screen.findByText(STAMPED_NOTICE)).toBeTruthy()
    expect(toast.warning).toHaveBeenCalledWith(STAMPED_NOTICE, expect.anything())
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('returned: no notice on the row, no warning toast', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: true })
    view([row({})])
    await confirmReturn()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(STAMPED_NOTICE)).toBeNull()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('a notice on one loan\'s row is not shown on another loan\'s row', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: true, notice: STAMPED_NOTICE })
    view([row({ id: 'm1', guardName: 'A' }), row({ id: 'm2', guardId: 'g-2', guardName: 'B' })])
    await confirmReturn(0)
    await screen.findByText(STAMPED_NOTICE)
    expect(screen.getAllByText(STAMPED_NOTICE)).toHaveLength(1)
  })
})
