// The grid cells carry sound-off IDS only. A click opens the card with those ids plus what it needs to
// load them (detachment, date, and the page's surface); a cell with only a day-off id still counts as
// having a sound-off; a cell with none opens the plain edit modal.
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
const cardProps = vi.fn()
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({
  default: (p: { target: unknown }) => { cardProps(p.target); return <div data-testid="soundoff-card" /> },
}))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => <div data-testid="edit-modal" /> }))

import DtrPivotTable from '../DtrPivotTable'

const D1 = '2026-06-01'
const D2 = '2026-06-02'
const D3 = '2026-06-03'
const cell = (over: Record<string, unknown> = {}) => ({
  entryId: 'e', hours: 8, isExtension: false, status: 'present', shift: 'DS', confirmed: false, edited: false,
  editReasonCode: null, editReasonDetail: null, editedByName: null, editedAt: null, confirmedByName: null, confirmedAt: null,
  flagType: null, soundoffIds: { start: null, end: null, dayOff: null }, source: 'other', darConflict: null, ...over,
})
const makeProps = (surface: 'reports-sa' | 'supervisor-dmc') => ({
  detachmentBlocks: [{
    detachmentId: 'det-1', detachmentName: 'Branch A',
    guards: [{
      guardId: 'g-1', guardName: 'Maria Santos', totalHours: 24,
      days: {
        [D1]: cell({ entryId: 'e-1', soundoffIds: { start: 's-1', end: 's-2', dayOff: null } }),
        [D2]: cell({ entryId: 'e-2', status: 'day_off', hours: 0, soundoffIds: { start: null, end: null, dayOff: 's-off' } }),
        [D3]: cell({ entryId: 'e-3' }),
      },
    }],
    totalHours: 24, authByDate: {}, primarySa: null, clientGuardPool: [],
  }],
  dates: [D1, D2, D3],
  periodStart: D1, periodEnd: D3, payrollPeriods: [],
  stats: { totalGuards: 1, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 3, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: null, isAdmin: true,
  currentStatusFilter: '', currentSearch: '', revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: surface,
  rosterEditableDetachmentIds: ['det-1'],
})
const renderIt = (surface: 'reports-sa' | 'supervisor-dmc' = 'reports-sa') =>
  render(<DtrPivotTable {...(makeProps(surface) as unknown as ComponentProps<typeof DtrPivotTable>)} />)
const tdFor = (col: number) => {
  const row = screen.getByText('Maria Santos', { selector: 'td span' }).closest('tr')!
  return row.querySelectorAll('td')[col] as HTMLElement
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DtrPivotTable cell click with sound-off ids', () => {
  it('opens the card with the cell\'s ids, detachment, date and the reports-sa surface', () => {
    renderIt('reports-sa')
    fireEvent.click(tdFor(1))
    expect(screen.getByTestId('soundoff-card')).toBeInTheDocument()
    expect(cardProps).toHaveBeenLastCalledWith(expect.objectContaining({
      surface: 'reports-sa', detachmentId: 'det-1', workDate: D1, guardId: 'g-1', entryId: 'e-1',
      soundoffIds: { start: 's-1', end: 's-2', dayOff: null },
    }))
    expect(cardProps.mock.calls.at(-1)![0]).not.toHaveProperty('startSoundoff')
  })

  it('passes the supervisor-dmc surface through on the supervisors portal', () => {
    renderIt('supervisor-dmc')
    fireEvent.click(tdFor(1))
    expect(cardProps).toHaveBeenLastCalledWith(expect.objectContaining({ surface: 'supervisor-dmc' }))
  })

  it('a cell with ONLY a day-off id still opens the card (not the edit modal)', () => {
    renderIt()
    fireEvent.click(tdFor(2))
    expect(screen.getByTestId('soundoff-card')).toBeInTheDocument()
    expect(screen.queryByTestId('edit-modal')).toBeNull()
    expect(cardProps).toHaveBeenLastCalledWith(expect.objectContaining({
      workDate: D2, soundoffIds: { start: null, end: null, dayOff: 's-off' },
    }))
  })

  it('a cell with no ids opens the edit modal, not the card', () => {
    renderIt()
    fireEvent.click(tdFor(3))
    expect(screen.getByTestId('edit-modal')).toBeInTheDocument()
    expect(screen.queryByTestId('soundoff-card')).toBeNull()
  })
})
