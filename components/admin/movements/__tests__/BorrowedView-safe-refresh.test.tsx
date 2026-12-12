import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RETURN_OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/return-borrowed'

// R4-B1 / R4-F1: these use the REAL safe-refresh module (only fetch, the router and the toaster are faked).
//  - the refresh after a rejected Return / Extend / safe cancel is owned by BorrowedView, not by the per-row dialog, so a filter / page / view
//    change that unmounts the row before the probe answers cannot drop it;
//  - an action that RETURNS (ok or a returned error) calls noteServerReached(): a connection-lost toast / armed online retry from an earlier
//    rejected attempt does not outlive it, and a returned error runs the owed recovery refresh.
const { refresh, fetchMock, toastMock, mocks } = vi.hoisted(() => ({
  refresh: vi.fn(),
  fetchMock: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
  mocks: { returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn(), cancelLoanSafely: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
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
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const ROW: BorrowedRow = {
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null,
}
const EXTEND_FAILED = 'Extend failed — check your connection and try again.'

// One probe the test settles by hand: `settleProbe(true)` = the server answered.
let settleProbe: (reachable: boolean) => void = () => {}
const deferProbe = () => fetchMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
  settleProbe = (reachable) => (reachable ? resolve({ ok: true }) : reject(new Error('offline')))
}))

beforeEach(() => {
  resetSafeRefresh() // a refresh an earlier test left owed (unreachable server) must not be settled by this one
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  mocks.returnBorrowedMovement.mockReset().mockResolvedValue({ ok: true })
  mocks.extendBorrowedReturn.mockReset().mockResolvedValue({ ok: true })
  mocks.cancelLoanSafely.mockReset().mockResolvedValue({ ok: true })
})

const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
function view(filter: 'active' | 'returned' = 'active') {
  return <BorrowedView rows={[ROW]} today="2026-10-05" filter={filter} canEdit />
}
async function extendSave() {
  const save = await waitFor(() => {
    const b = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(b.disabled).toBe(false)
    return b
  })
  await click(save)
}
async function openExtend() {
  await click(screen.getByRole('button', { name: /Extend/ }))
  fireEvent.change(await screen.findByDisplayValue('2026-10-10'), { target: { value: '2026-10-20' } })
  await extendSave()
}
async function returnNow() {
  await click(screen.getByRole('button', { name: /Return now/ }))
  await dialog()
  await click(await dialogBtn('Return now'))
}

const PAIR = [
  { ...ROW, id: 'm1', openLoanCount: 2, safeCancel: null },
  { ...ROW, id: 'm2', openLoanCount: 2, safeCancel: { movementId: 'm2', atName: 'Site A', homeName: 'Home Det' } },
] as BorrowedRow[]

describe('BorrowedView — the recovery refresh is the view\'s, and an action that returns clears it', () => {
  it('Extend rejects, the probe fails, a successful retry dismisses the connection-lost toast and disarms the online retry', async () => {
    mocks.extendBorrowedReturn.mockRejectedValueOnce(new Error('boom'))
    deferProbe()
    render(view())
    await openExtend()
    expect(await screen.findByText(EXTEND_FAILED)).toBeTruthy()
    await act(async () => { settleProbe(false) })
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    toastMock.dismiss.mockClear()

    fetchMock.mockResolvedValue({ ok: true }) // the server answers the ok path's own probe
    await extendSave() // the retry succeeds (default ok)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the ok path's own repaint, through the safe refresh
    expect(toastMock.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    // disarmed: coming back online does not probe or repaint again (2 probes in all: the rejected attempt's and the ok path's)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Catches a bare router.refresh() after a SAVED extension: with the server unreachable it hard-reloads the page (to /offline) and the admin loses the screen.
  it('Extend saves while the server is unreachable: the popover closes, nothing hard-reloads (no router refresh), the connection toast shows and Extend is usable again', async () => {
    fetchMock.mockRejectedValue(new Error('offline')) // the ok path's probe fails
    render(view())
    await openExtend()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    expect(mocks.extendBorrowedReturn).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: /Extend/ }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('Return rejects, then the filter changes (the row unmounts) before the probe answers: the view still refreshes once', async () => {
    mocks.returnBorrowedMovement.mockRejectedValue(new Error('boom'))
    deferProbe()
    const { rerender } = render(view('active'))
    await returnNow()
    expect(await screen.findByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeTruthy()
    rerender(view('returned')) // the loan is no longer on the active tab: its row (and ReturnDialog) unmount
    await waitFor(() => expect(screen.queryByText(RETURN_OUTCOME_UNKNOWN_MESSAGE)).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { settleProbe(true) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned error after a rejected attempt runs the owed recovery refresh once', async () => {
    mocks.extendBorrowedReturn
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: false, error: 'Only admins can extend a borrowed return.' })
    deferProbe()
    render(view())
    await openExtend()
    expect(await screen.findByText(EXTEND_FAILED)).toBeTruthy()
    await act(async () => { settleProbe(false) }) // toast shown + online retry armed
    fetchMock.mockResolvedValue({ ok: true })
    await extendSave() // comes back as an error: the earlier attempt may have committed and nothing repainted
    expect(await screen.findByText('Only admins can extend a borrowed return.')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastMock.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned error with NO earlier rejection owes nothing: no refresh', async () => {
    mocks.extendBorrowedReturn.mockResolvedValue({ ok: false, error: 'Only admins can extend a borrowed return.' })
    render(view())
    await openExtend()
    expect(await screen.findByText('Only admins can extend a borrowed return.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('safe cancel: a rejection whose probe failed, then a returned refusal: one owed refresh, no second one from the online event', async () => {
    mocks.cancelLoanSafely
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: false, error: 'This guard\'s loans changed since the page loaded. Refresh and check them again.' })
    deferProbe()
    render(<BorrowedView rows={PAIR} today="2026-10-05" filter="active" canEdit />)
    const cancel = async () => {
      await click(await screen.findByRole('button', { name: 'Cancel this loan' }))
      await dialog()
      await click(await dialogBtn('Cancel loan'))
    }
    await cancel()
    await act(async () => { settleProbe(false) }) // toast shown + online retry armed
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    fetchMock.mockResolvedValue({ ok: true })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Cancel this loan' }) as HTMLButtonElement).disabled).toBe(false))
    await cancel()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the owed recovery refresh
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
