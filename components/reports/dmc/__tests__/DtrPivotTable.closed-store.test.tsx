// A closed store's block carries `closedAfter` (its last day served). Days after it are muted: no "x / click to add entry"
// placeholder, not clickable, no authorization figure. A day that still holds an entry renders as usual; days up to and including
// the last day are untouched; an active store (no closedAfter) is unchanged.
import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: vi.fn() }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => <div data-testid="edit-modal" /> }))

import DtrPivotTable from '../DtrPivotTable'

const D1 = '2026-10-01'
const D2 = '2026-10-02' // last day served
const D3 = '2026-10-03'
const D4 = '2026-10-04'
const cell = (over: Record<string, unknown> = {}) => ({
  entryId: 'e', hours: 8, isExtension: false, status: 'present', shift: 'DS', confirmed: false, edited: false,
  editReasonCode: null, editReasonDetail: null, editedByName: null, editedAt: null, confirmedByName: null, confirmedAt: null,
  flagType: null, soundoffIds: { start: null, end: null, dayOff: null }, source: 'other', darConflict: null, ...over,
})
const props = (closedAfter: string | null, days: Record<string, unknown>) => ({
  detachmentBlocks: [{
    detachmentId: 'det-1', detachmentName: 'Branch A',
    guards: [{ guardId: 'g-1', guardName: 'Maria Santos', totalHours: 8, days }],
    totalHours: 8,
    authByDate: Object.fromEntries([D1, D2, D3, D4].map((d) => [d, { ds: 2, ns: 1 }])),
    primarySa: null, clientGuardPool: [], closedAfter,
  }],
  dates: [D1, D2, D3, D4],
  periodStart: D1, periodEnd: D4, payrollPeriods: [],
  stats: { totalGuards: 1, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 1, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: null, isAdmin: true,
  currentStatusFilter: '', currentSearch: '', revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'reports-sa' as const,
  rosterEditableDetachmentIds: ['det-1'],
})
const renderIt = (closedAfter: string | null, days: Record<string, unknown>) =>
  render(<DtrPivotTable {...(props(closedAfter, days) as unknown as ComponentProps<typeof DtrPivotTable>)} />)
const guardRow = () => screen.getByText('Maria Santos', { selector: 'td span' }).closest('tr')!
const tdFor = (col: number) => guardRow().querySelectorAll('td')[col] as HTMLElement

afterEach(cleanup)

describe('DtrPivotTable — closed store', () => {
  it('days after the last day are muted: no placeholder, no tooltip to add an entry, not clickable', () => {
    renderIt(D2, { [D1]: cell({ entryId: 'e1' }), [D2]: null, [D3]: null, [D4]: null })
    // col 0 is the name cell; D1..D4 are columns 1..4
    expect(tdFor(2).textContent).toBe('x') // the last day served itself is still a normal empty day
    expect(tdFor(2).getAttribute('title')).toBe('Click to add entry')
    for (const col of [3, 4]) {
      expect(tdFor(col).textContent).toBe('·')
      expect(tdFor(col).hasAttribute('data-closed-day')).toBe(true)
      expect(tdFor(col).getAttribute('title')).toMatch(/Store closed after/)
      fireEvent.click(tdFor(col))
    }
    expect(screen.queryByTestId('edit-modal')).toBeNull()
    fireEvent.click(tdFor(2))
    expect(screen.getByTestId('edit-modal')).toBeTruthy()
  })

  it('the authorization rows show no figure after the last day, and the days up to it keep theirs', () => {
    renderIt(D2, { [D1]: cell(), [D2]: null, [D3]: null, [D4]: null })
    const authDs = screen.getByText('Auth DS').closest('tr')!
    const cellsDs = Array.from(authDs.querySelectorAll('td')).map((t) => t.textContent)
    expect(cellsDs.slice(1, 5)).toEqual(['2', '2', '·', '·'])
    const authNs = screen.getByText('Auth NS').closest('tr')!
    expect(Array.from(authNs.querySelectorAll('td')).map((t) => t.textContent).slice(1, 5)).toEqual(['1', '1', '·', '·'])
  })

  it('a day after the last day that already holds an entry still renders it (the data is never hidden)', () => {
    renderIt(D2, { [D1]: cell({ entryId: 'e1' }), [D3]: cell({ entryId: 'e3', hours: 6 }) })
    expect(tdFor(3).textContent).toContain('6')
    expect(tdFor(3).hasAttribute('data-closed-day')).toBe(false)
  })

  it('an active store (no closedAfter) paints every empty day as before', () => {
    renderIt(null, { [D1]: cell(), [D2]: null, [D3]: null, [D4]: null })
    for (const col of [2, 3, 4]) expect(tdFor(col).textContent).toBe('x')
    expect(document.querySelector('[data-closed-day]')).toBeNull()
    expect(Array.from(screen.getByText('Auth DS').closest('tr')!.querySelectorAll('td')).map((t) => t.textContent).slice(1, 5)).toEqual(['2', '2', '2', '2'])
  })
})
