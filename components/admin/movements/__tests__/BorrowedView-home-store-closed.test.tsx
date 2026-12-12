import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// Closed-store checks (3b-1 B3): an OPEN loan whose home store has since closed shows a read-time "Home store closed" chip, so the
// admin sees BEFORE pressing "Return now" that the return will offer "Return without a store". A loan whose home store is open, and
// a returned loan, show none. No new column: the page derives `homeClosed` from the embed and the view only draws it.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  returnBorrowedMovement: vi.fn(),
  extendBorrowedReturn: vi.fn(),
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
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null, ...over,
})

const CHIP = /Home store closed/

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.clearAllMocks() })

describe('BorrowedView: "Home store closed" chip', () => {
  it('open loan + closed home store: the chip with the closing day (PHT date), next to the route', () => {
    render(<BorrowedView rows={[row({ homeClosed: { endDate: '2026-10-03' } })]} today="2026-10-05" filter="active" canEdit />)
    const chip = screen.getByText(CHIP)
    expect(chip).toBeTruthy()
    expect(chip.closest('[title]')?.textContent).toContain('October 3, 2026')
    expect(document.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-03')
    // the chip does not take the Return button away: the admin still presses it and the server offers the no-store return
    expect(screen.getByRole('button', { name: /Return now/ })).toBeEnabled()
  })

  it('a legacy undated closure still shows the chip, without a date', () => {
    render(<BorrowedView rows={[row({ homeClosed: { endDate: null } })]} today="2026-10-05" filter="active" canEdit />)
    expect(screen.getByText(CHIP)).toBeTruthy()
    expect(document.querySelector('time')).toBeNull()
  })

  it('open loan + open home store: no chip', () => {
    render(<BorrowedView rows={[row({ homeClosed: null })]} today="2026-10-05" filter="active" canEdit />)
    expect(screen.queryByText(CHIP)).toBeNull()
  })

  it('a row the page sent without the field (unknown): no chip', () => {
    render(<BorrowedView rows={[row({})]} today="2026-10-05" filter="active" canEdit />)
    expect(screen.queryByText(CHIP)).toBeNull()
  })

  it('returned loan: no chip, even if the home store is closed now', () => {
    render(
      <BorrowedView
        rows={[row({ returnedAt: '2026-10-04T01:00:00Z', homeClosed: { endDate: '2026-10-03' } })]}
        today="2026-10-05"
        filter="returned"
        canEdit
      />,
    )
    expect(screen.queryByText(CHIP)).toBeNull()
  })

  it('only the loan whose home store closed carries the chip', () => {
    render(
      <BorrowedView
        rows={[row({ id: 'm1', homeClosed: { endDate: '2026-10-03' } }), row({ id: 'm2', guardId: 'g-2', guardName: 'Maria Santos', homeClosed: null })]}
        today="2026-10-05"
        filter="active"
        canEdit
      />,
    )
    expect(screen.getAllByText(CHIP)).toHaveLength(1)
  })
})
