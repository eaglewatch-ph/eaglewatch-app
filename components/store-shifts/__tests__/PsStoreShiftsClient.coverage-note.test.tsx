// The duty-window coverage note on the PS dashboard (spec §3): "Show stores" must beat a still-pending
// search debounce, land on exactly the problem stores, and be replaced by any later matrix drill.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

const PATH = '/dashboard/reports/securityassistant/planet-sports/store-shifts'
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => '/dashboard/reports/securityassistant/planet-sports/store-shifts',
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

import PsStoreShiftsClient from '../PsStoreShiftsClient'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { buildAuthView } from '@/lib/store-shifts/auth-view'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import type { DqItem, ManpowerAgg, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

const agg = {
  manHours: [], manHoursTotal: 0, authManHours: [], authManHoursTotal: 0, relievers: [], relieverTotal: 0,
  relieverByRatio: [], slotsTotal: 0, slotsFilled: 0, vacancies: 0, idofPosts: [],
} as unknown as ManpowerAgg
const mk = (id: string, name: string, region: string, over: Partial<StoreRollup>): StoreRollup => ({
  id, name, city: 'Manila', region, area: region, saRefs: [], franchiseOwner: null, relieverRatio: '5:1',
  brand: 'Planet Sports', basis: 'window', dayHours: 12, nightHours: null, dayWindow: '08:00-20:00', nightWindow: null,
  windowState: { day: 'complete', night: 'blank' },
  hasDayPostIdof: true, hasNightPostIdof: false, authDayToday: 1, authNightToday: 0, dayDrift: false, nightDrift: false,
  netRelieverDs: 0, netRelieverNs: 0, netRelieverTotal: 0, authManHoursDay: 12, authManHoursNight: 0,
  slotsTotal: 1, slotsFilled: 1, guards: [], ...over,
}) as StoreRollup
// windowed (NCR) · fillable: live post, blank window (NCR) · unauthorized: no live post (Region 3)
const STORES = [
  mk('w', 'Alpha Windowed', 'NCR', {}),
  mk('f', 'Bravo Fillable', 'NCR', { basis: 'idof', dayWindow: null, windowState: { day: 'blank', night: 'blank' } }),
  mk('u', 'Charlie Unauthorized', 'Region 3', { basis: 'none', dayWindow: null, windowState: { day: 'blank', night: 'blank' }, hasDayPostIdof: false, authDayToday: 0 }),
]
const DQ: DqItem[] = [{ detId: 'f', store: 'Bravo Fillable', region: 'NCR', shift: 'day', kind: 'idof_no_window', detail: '', saRefs: [] }]
const matrix: BrandMatrix = {
  areas: ['NCR', 'Region 3'], rows: [{ brand: 'Planet Sports', cells: { NCR: 2, 'Region 3': 1 }, total: 3, siteCount: 3 }],
  areaTotals: { NCR: 2, 'Region 3': 1 }, grandTotal: 3, totalSites: 3,
}
const auth = buildAuthView({ rollup: { agg, perStore: STORES }, idofsByDet: new Map(), asOf: '2026-10-06', isToday: true })
const trend: DashboardTrend = {
  range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01', adjusted: false,
  clampedToEarliest: false, points: [], live: [],
}

function renderPs(aggOverride: ManpowerAgg = agg) {
  return render(
    <PsStoreShiftsClient
      stores={STORES} dq={DQ} agg={aggOverride} matrix={matrix} authMatrix={matrix} auth={auth} authAdjusted={false}
      kpis={{ distinctStores: 3 }} trend={trend} shiftCounts={{} as never}
      canEditMasterLists={false} canViewEmployees={false} canEditClients={false} canViewDetachments={false}
      fixContext={null}
    />,
  )
}
const listCard = () => within(screen.getByRole('heading', { name: 'Store list' }).closest('[data-slot="card"]') as HTMLElement)
/** Store names that appear as store-list rows (desktop table body). */
const listed = () => ['Alpha Windowed', 'Bravo Fillable', 'Charlie Unauthorized'].filter((n) => listCard().queryAllByText(n).length > 0)

beforeEach(() => {
  __resetUrlParamsOptimistic()
  window.history.replaceState(null, '', `${PATH}?area=NCR`)
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.useRealTimers() })

describe('PsStoreShiftsClient — duty-window coverage note', () => {
  it('the stores tile says "with a post · of N" against the whole list', () => {
    renderPs()
    expect(screen.getByText('with a post · of 3')).toBeTruthy()
  })

  it('shows the headline from the real coverage', () => {
    renderPs()
    expect(screen.getByRole('note').textContent).toContain('Scheduled fully covers 1 of 3 stores.')
    expect(screen.getByRole('note').textContent).toContain('1 can be filled in bulk')
    expect(screen.getByRole('note').textContent).toContain('1 has no authorization')
  })

  it('Show stores beats a pending search debounce: nowindow=1, no area, no q, rows = the problem stores; a matrix cell then clears nowindow', async () => {
    vi.useFakeTimers()
    renderPs()
    expect(listed()).toEqual(['Alpha Windowed', 'Bravo Fillable'])   // ?area=NCR

    fireEvent.change(screen.getByPlaceholderText('Search store / city / SA…'), { target: { value: 'foo' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show stores' }))   // before the 350 ms debounce fires
    await act(async () => { vi.advanceTimersByTime(500) })                              // the late debounce must not re-apply q

    const sp = new URLSearchParams(window.location.search)
    expect(sp.get('nowindow')).toBe('1')
    expect(sp.has('area')).toBe(false)
    expect(sp.has('q')).toBe(false)
    expect((screen.getByPlaceholderText('Search store / city / SA…') as HTMLInputElement).value).toBe('')
    expect(listed()).toEqual(['Bravo Fillable', 'Charlie Unauthorized'])

    // a Brand × Area cell drill replaces the coverage filter
    const matrixCard = screen.getByRole('heading', { name: 'Brand × Area' }).closest('[data-slot="card"]') as HTMLElement
    fireEvent.click(within(matrixCard).getByRole('button', { name: 'Filter store list to Planet Sports in NCR' }))
    expect(new URLSearchParams(window.location.search).has('nowindow')).toBe(false)
  })
})

describe('PsStoreShiftsClient — headline posts tiles', () => {
  it('counts covered posts, not occupied slots: an over-filled store beside a vacancy never reads N/N or green', () => {
    // 4 slots occupied of 4 required, but 2 posts uncovered (extra guards stacked at other stores)
    renderPs({ ...agg, slotsTotal: 4, slotsFilled: 4, vacancies: 2 } as ManpowerAgg)
    expect(screen.getByText('of 4 required')).toBeTruthy()
    // the "Manned posts" tile's own value + tone (its value <p> is the label's previous sibling)
    const mannedValue = screen.getByText('Manned posts').previousElementSibling as HTMLElement
    expect(mannedValue.textContent).toBe('2')
    expect(mannedValue.className).toContain('text-amber-700')
    expect(mannedValue.className).not.toContain('text-green-700')
    expect(screen.getByText('2/4 posts filled')).toBeTruthy()
    expect(screen.queryByText('4/4 posts filled')).toBeNull()
    expect(screen.queryByText('4/4 guards filled')).toBeNull()
  })
})

describe('PsStoreShiftsClient — "No duty window" list filter', () => {
  it('ticking it lists exactly the coverage.problem stores and writes nowindow=1; unticking restores the list and drops the param', () => {
    window.history.replaceState(null, '', PATH)   // no area: the whole list
    renderPs()
    expect(listed()).toEqual(['Alpha Windowed', 'Bravo Fillable', 'Charlie Unauthorized'])
    const box = within(screen.getByRole('heading', { name: 'Store list' }).closest('[data-slot="card"]') as HTMLElement).getByLabelText('No duty window')
    fireEvent.click(box)
    expect(new URLSearchParams(window.location.search).get('nowindow')).toBe('1')
    expect(listed()).toEqual(['Bravo Fillable', 'Charlie Unauthorized'])
    fireEvent.click(box)
    expect(new URLSearchParams(window.location.search).has('nowindow')).toBe(false)
    expect(listed()).toEqual(['Alpha Windowed', 'Bravo Fillable', 'Charlie Unauthorized'])
  })
})
