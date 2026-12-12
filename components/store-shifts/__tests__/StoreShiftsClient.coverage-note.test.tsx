// The duty-window coverage note on the McDonald's dashboard (spec §3) — same contract as the PS one:
// "Show stores" beats a pending search debounce, lands on exactly the problem stores, and a later
// matrix drill replaces it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

const PATH = '/dashboard/reports/securityassistant/mcdonalds/store-shifts'
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/store-shifts',
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({ HealthBarChart: () => null }))
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({ HealthLineChart: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: vi.fn(), undoBackfillDutyWindows: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({
  clearDutyWindow: vi.fn(), undoClearDutyWindow: vi.fn(),
  terminateDetachmentFromDq: vi.fn(), undoTerminateDetachmentFromDq: vi.fn(),
}))

import StoreShiftsClient, { type SummaryView } from '../StoreShiftsClient'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { buildAuthView } from '@/lib/store-shifts/auth-view'
import type { DqItem, ManpowerAgg, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

const cell = (total: number) => ({ day: total, night: 0, total })
const agg = {
  manHours: [{ region: 'NCR', cell: cell(24) }, { region: 'Region 3', cell: cell(0) }, { region: 'Combined', cell: cell(24) }],
  manHoursTotal: 24,
  authManHours: [{ region: 'NCR', cell: cell(24) }, { region: 'Region 3', cell: cell(0) }, { region: 'Combined', cell: cell(24) }],
  authManHoursTotal: 24, relievers: [], relieverTotal: 0, relieverByRatio: [], slotsTotal: 3, slotsFilled: 3, vacancies: 0,
  idofPosts: [{ region: 'NCR', day: 2, night: 0 }, { region: 'Region 3', day: 0, night: 0 }, { region: 'Combined', day: 2, night: 0 }],
} as unknown as ManpowerAgg
const mk = (id: string, name: string, region: string, over: Partial<StoreRollup>): StoreRollup => ({
  id, name, city: 'Manila', region, area: region, saRefs: [], franchiseOwner: null, relieverRatio: '5:1', brand: null,
  basis: 'window', dayHours: 12, nightHours: null, dayWindow: '06:00-18:00', nightWindow: null,
  windowState: { day: 'complete', night: 'blank' },
  hasDayPostIdof: true, hasNightPostIdof: false, authDayToday: 1, authNightToday: 0, dayDrift: false, nightDrift: false,
  netRelieverDs: 0, netRelieverNs: 0, netRelieverTotal: 0, authManHoursDay: 12, authManHoursNight: 0,
  slotsTotal: 1, slotsFilled: 1, guards: [], ...over,
}) as StoreRollup
const BLANK = { dayWindow: null, dayHours: null, windowState: { day: 'blank', night: 'blank' } } as const
// windowed (NCR) · fillable: live post, blank window (NCR) · unauthorized: no live post (Region 3)
const STORES = [
  mk('w', 'Alpha Windowed', 'NCR', {}),
  mk('f', 'Bravo Fillable', 'NCR', { basis: 'none', ...BLANK }),
  mk('u', 'Charlie Unauthorized', 'Region 3', { basis: 'none', ...BLANK, hasDayPostIdof: false, authDayToday: 0 }),
]
const DQ: DqItem[] = [{ detId: 'f', store: 'Bravo Fillable', region: 'NCR', shift: 'day', kind: 'idof_no_window', detail: '', saRefs: [] }]
const summary: SummaryView = {
  clientName: 'McDonalds', hoursPresent: [12], totalPosts: 3, distinctStores: 3, dayPosts: 3, nightPosts: 0,
  regions: [
    { region: 'NCR', totalPosts: 2, cells: [{ hours: 12, day: 2, night: 0 }] },
    { region: 'Region 3', totalPosts: 1, cells: [{ hours: 12, day: 1, night: 0 }] },
    { region: 'Combined', totalPosts: 3, cells: [{ hours: 12, day: 3, night: 0 }] },
  ],
}
const auth = buildAuthView({ rollup: { agg, perStore: STORES }, idofsByDet: new Map(), asOf: '2026-10-06', isToday: true })
const trend: DashboardTrend = {
  range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01', adjusted: false,
  clampedToEarliest: false, points: [], live: [],
}

function renderMcdo() {
  return render(
    <StoreShiftsClient
      summary={summary} stores={STORES} dq={DQ} agg={agg} auth={auth} authAdjusted={false} trend={trend}
      shiftCounts={{} as never} canEditMasterLists={false} canViewEmployees={false} canEditClients={false} canViewDetachments={false}
      fixContext={null}
    />,
  )
}
const listCard = () => within(screen.getByRole('heading', { name: 'Store list' }).closest('[data-slot="card"]') as HTMLElement)
const listed = () => ['Alpha Windowed', 'Bravo Fillable', 'Charlie Unauthorized'].filter((n) => listCard().queryAllByText(n).length > 0)

beforeEach(() => {
  __resetUrlParamsOptimistic()
  window.history.replaceState(null, '', `${PATH}?region=NCR`)
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.useRealTimers() })

describe('StoreShiftsClient — duty-window coverage note', () => {
  it('the stores tile says "with a post · of N" against the whole list', () => {
    renderMcdo()
    expect(screen.getByText('with a post · of 3')).toBeTruthy()
  })

  it('shows the headline from the real coverage', () => {
    renderMcdo()
    expect(screen.getByRole('note').textContent).toContain('Scheduled fully covers 1 of 3 stores.')
    expect(screen.getByRole('note').textContent).toContain('1 can be filled in bulk')
    expect(screen.getByRole('note').textContent).toContain('1 has no authorization')
  })

  it('Show stores beats a pending search debounce: nowindow=1, no region, no q, rows = the problem stores; a matrix row then clears nowindow', async () => {
    vi.useFakeTimers()
    renderMcdo()
    expect(listed()).toEqual(['Alpha Windowed', 'Bravo Fillable'])   // ?region=NCR

    fireEvent.change(screen.getByPlaceholderText('Search store, city, SA…'), { target: { value: 'foo' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show stores' }))   // before the 350 ms debounce fires
    await act(async () => { vi.advanceTimersByTime(500) })                              // the late debounce must not re-apply q

    const sp = new URLSearchParams(window.location.search)
    expect(sp.get('nowindow')).toBe('1')
    expect(sp.has('region')).toBe(false)
    expect(sp.has('q')).toBe(false)
    expect((screen.getByPlaceholderText('Search store, city, SA…') as HTMLInputElement).value).toBe('')
    expect(listed()).toEqual(['Bravo Fillable', 'Charlie Unauthorized'])

    fireEvent.click(screen.getByRole('button', { name: 'Filter store list to NCR, Dayshift, 12-hour shift' }))
    expect(new URLSearchParams(window.location.search).has('nowindow')).toBe(false)
  })
})

describe('StoreShiftsClient — "No duty window" list filter', () => {
  it('ticking it lists exactly the coverage.problem stores and writes nowindow=1; unticking restores the list and drops the param', () => {
    window.history.replaceState(null, '', PATH)   // no region: the whole list
    renderMcdo()
    expect(listed()).toEqual(['Alpha Windowed', 'Bravo Fillable', 'Charlie Unauthorized'])
    const box = listCard().getByLabelText('No duty window')
    fireEvent.click(box)
    expect(new URLSearchParams(window.location.search).get('nowindow')).toBe('1')
    expect(listed()).toEqual(['Bravo Fillable', 'Charlie Unauthorized'])
    fireEvent.click(box)
    expect(new URLSearchParams(window.location.search).has('nowindow')).toBe(false)
    expect(listed()).toEqual(['Alpha Windowed', 'Bravo Fillable', 'Charlie Unauthorized'])
  })
})
