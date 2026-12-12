import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

// Borrowed Guards, PR 4b Task 11: a RETURNED loan shows who returned it and when, under the "Returned" pill, in the table AND the card.
// "Returned by {name} on {date}" when returned_by resolves; "Returned on {date}" when it is NULL (the nightly job, or a press before 4b:
// the two cannot be told apart, so no name is guessed). The date is <PhtDate> of returned_at (invariant 5). Active/overdue rows show nothing new.

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({ returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
const view = vi.hoisted(() => ({ mode: 'table' as 'table' | 'cards' }))
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: view.mode, setView: vi.fn(), isPhone: false }) }))
vi.mock('@/lib/use-card-columns', () => ({
  useCardColumns: () => [2, vi.fn()],
  CARD_GRID_CLASS: { 1: '', 2: '', 3: '', 4: '' },
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/CoverageCell', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementRowActions', async () => (await import('@/__tests__/helpers/borrowed-row-actions-stub')).default)

import BorrowedView, { type BorrowedRow } from '../BorrowedView'

// 2026-11-10T16:30:00Z is 00:30 on 11 Nov in Manila: a UTC formatter would print 10 Nov.
const RETURNED_AT = '2026-11-10T16:30:00Z'

const row = (over: Partial<BorrowedRow>): BorrowedRow => ({
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-11-01', expectedReturn: '2026-11-10', returnedAt: null,
  returnedByName: null, notes: null, reviewerNotes: null, createdAt: '2026-11-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null, ...over,
})

const lineOf = (el: HTMLElement) => el.textContent?.replace(/\s+/g, ' ').trim()

beforeEach(() => { view.mode = 'table' })

describe.each(['table', 'cards'] as const)('returned line (%s view)', (mode) => {
  beforeEach(() => { view.mode = mode })
  // The phone card keeps the returned line in its Details region (the face has one fact line): open it first.
  const show = (rows: BorrowedRow[]) => {
    render(<BorrowedView rows={rows} today="2026-11-12" filter="returned" canEdit />)
    if (mode === 'cards') fireEvent.click(screen.getByRole('button', { name: 'Details' }))
  }

  it('a named returner: "Returned by Ana Cruz on" + the PHT date (11 Nov, not the UTC 10 Nov)', () => {
    show([row({ returnedAt: RETURNED_AT, returnedByName: 'Ana Cruz' })])
    const line = screen.getByTestId('returned-line')
    expect(lineOf(line)).toBe('Returned by Ana Cruz on November 11, 2026')
    expect(within(line).getByText('November 11, 2026').tagName).toBe('TIME')
    expect(within(line).getByText('November 11, 2026')).toHaveAttribute('datetime', '2026-11-11')
  })

  it('no returner (nightly job / before 4b): "Returned on {date}" and no "by"', () => {
    show([row({ returnedAt: RETURNED_AT, returnedByName: null })])
    const line = screen.getByTestId('returned-line')
    expect(lineOf(line)).toBe('Returned on November 11, 2026')
    expect(line.textContent).not.toMatch(/\bby\b/)
  })

  it('an unnamed returner shows the resolver\'s own fallback', () => {
    show([row({ returnedAt: RETURNED_AT, returnedByName: '(unnamed)' })])
    expect(lineOf(screen.getByTestId('returned-line'))).toBe('Returned by (unnamed) on November 11, 2026')
  })
})

describe('active and overdue rows show no returned line', () => {
  it.each([['table'], ['cards']] as const)('%s view', (mode) => {
    view.mode = mode
    render(<BorrowedView rows={[row({ id: 'a', expectedReturn: '2026-11-20' }), row({ id: 'o', expectedReturn: '2026-11-01' })]} today="2026-11-12" filter="active" canEdit />)
    expect(screen.queryByTestId('returned-line')).toBeNull()
    expect(screen.queryByText(/Returned (by|on)/)).toBeNull()
  })
})
