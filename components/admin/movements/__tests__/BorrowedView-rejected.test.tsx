import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { RETURN_OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/return-borrowed'

// returnBorrowedMovement / extendBorrowedReturn no longer revalidate, so BorrowedView is the
// only repaint. A REJECTED call (network drop / deploy / crash) may already have written:
// show a message, clear the busy state, and repaint exactly once. A returned error wrote
// nothing: message, no repaint.

const refresh = vi.fn()
const safeRefresh = vi.fn()
const breadcrumb = vi.fn()
// h34: the recovery refresh after a rejected Return is the hook's safe refresh; `safeRefresh` stands for it (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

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

const ROW: BorrowedRow = {
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null,
}

function renderView() {
  return render(<BorrowedView rows={[ROW]} today="2026-10-05" filter="active" canEdit />)
}
async function click(el: HTMLElement) {
  await act(async () => { fireEvent.click(el) })
}

let consoleErr: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  consoleErr = vi.spyOn(console, 'error')
  refresh.mockReset()
  safeRefresh.mockReset()
  breadcrumb.mockReset()
  mocks.returnBorrowedMovement.mockReset().mockResolvedValue({ ok: true })
  mocks.extendBorrowedReturn.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => {
  const noise = consoleErr.mock.calls.filter((c: unknown[]) => /not wrapped in act/.test(String(c[0])))
  consoleErr.mockRestore()
  expect(noise).toEqual([])
})

describe('BorrowedView ReturnDialog.handleConfirm', () => {
  async function openAndConfirm() {
    renderView()
    await click(screen.getByRole('button', { name: /Return now/ }))
    await dialog()
    await click(await dialogBtn('Return now'))
  }

  it('ok: refreshes once', async () => {
    await openAndConfirm()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1)
  })

  it('returned error (nothing written): row message, no refresh', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: 'Not an active borrowed loan.' })
    await openAndConfirm()
    expect(await screen.findByText('Not an active borrowed loan.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error with outcomeUnknown (a lost reply, #2017): the row message, ONE action.rejected breadcrumb and exactly one safe refresh', async () => {
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: RETURN_OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
    await openAndConfirm()
    expect(await screen.findByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeTruthy()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'borrowed:return')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('REJECTS: the fixed D1 sentence (never the exception text), ONE action.rejected breadcrumb, repaints once, the dialog closes and the trigger is usable again', async () => {
    mocks.returnBorrowedMovement.mockRejectedValue(new Error('network down secret_sql_text'))
    await openAndConfirm()
    expect(await screen.findByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeTruthy()
    expect(screen.queryByText(/secret_sql_text|network down/)).toBeNull()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect((screen.getByRole('button', { name: /Return now/ }) as HTMLButtonElement).disabled).toBe(false))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'borrowed:return')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled() // never a bare router.refresh() (h34)
  })

  it('REJECTS with a NEXT_REDIRECT: no error text, no breadcrumb, no repaint (the action succeeded and redirected)', async () => {
    mocks.returnBorrowedMovement.mockRejectedValue(nextRedirect())
    await openAndConfirm()
    await waitFor(() => expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('a double click on the confirm button reaches the action once', async () => {
    const d = deferred<{ ok: true }>()
    mocks.returnBorrowedMovement.mockReturnValue(d.promise)
    renderView()
    await click(screen.getByRole('button', { name: /Return now/ }))
    await dialog()
    const btn = await dialogBtn('Return now')
    await act(async () => { fireEvent.click(btn); fireEvent.click(btn) })
    expect(mocks.returnBorrowedMovement).toHaveBeenCalledTimes(1)
    await act(async () => { d.resolve({ ok: true }) })
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })
})

describe('BorrowedView ExtendPopover.handleSave', () => {
  async function openAndSave() {
    renderView()
    await click(screen.getByRole('button', { name: /Extend/ }))
    const input = await screen.findByDisplayValue('2026-10-10')
    fireEvent.change(input, { target: { value: '2026-10-20' } })
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    await click(save)
  }

  it('ok: closes and refreshes once', async () => {
    await openAndSave()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(mocks.extendBorrowedReturn).toHaveBeenCalledTimes(1)
  })

  it('returned error (nothing written): message in the popover, no refresh', async () => {
    mocks.extendBorrowedReturn.mockResolvedValue({ ok: false, error: 'Only admins can extend a borrowed return.' })
    await openAndSave()
    expect(await screen.findByText('Only admins can extend a borrowed return.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('REJECTS: fixed text (never the exception text), ONE action.rejected breadcrumb, ONE safe refresh and no bare router.refresh(); Save re-enabled, popover stays open', async () => {
    mocks.extendBorrowedReturn.mockRejectedValue(new Error('network down secret_sql_text'))
    await openAndSave()
    expect(await screen.findByText('Extend failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/secret_sql_text|network down/)).toBeNull()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'borrowed:extend-return')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('BorrowedView Review placement shortcut (#1907)', () => {
  it('a returned row carries the link the server built; a row without one shows none', () => {
    const href = '/dashboard/admin/deployment/guard-movement?new=g-2&type=assignment_order&review=placement'
    const flagged: BorrowedRow = { ...ROW, id: 'm3', guardName: 'Ana Reyes', guardId: 'g-3', returnedAt: '2026-10-04T01:00:00Z', placementReviewHref: href }
    const plain: BorrowedRow = { ...ROW, id: 'm4', guardName: 'Ben Cruz', guardId: 'g-4', returnedAt: '2026-10-04T01:00:00Z' }
    render(<BorrowedView rows={[flagged, plain]} today="2026-10-05" filter="returned" canEdit />)
    const links = screen.getAllByRole('link', { name: 'Review placement' })
    expect(links.length).toBeGreaterThan(0)
    for (const l of links) expect(l.getAttribute('href')).toBe(href)
  })
})

describe('BorrowedView All filter (every loan, open and returned)', () => {
  const RETURNED: BorrowedRow = { ...ROW, id: 'm2', guardName: 'Maria Santos', guardCode: 'G-2', guardId: 'g-2', returnedAt: '2026-10-04T01:00:00Z' }

  it('shows the open and the returned loan, counts both, and the other buckets stay exclusive', () => {
    const { unmount } = render(<BorrowedView rows={[ROW, RETURNED]} today="2026-10-05" filter="all" canEdit />)
    expect(screen.getAllByText('Juan Dela Cruz').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Maria Santos').length).toBeGreaterThan(0)
    expect(within(screen.getByRole('button', { name: /^All/ })).getByText('2')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('true')
    unmount()
    render(<BorrowedView rows={[ROW, RETURNED]} today="2026-10-05" filter="returned" canEdit />)
    expect(screen.queryByText('Juan Dela Cruz')).toBeNull()
    expect(screen.getAllByText('Maria Santos').length).toBeGreaterThan(0)
  })
})
