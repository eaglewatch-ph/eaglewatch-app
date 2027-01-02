// The duty-window coverage note on the Dashboard (spec §3): its headline, and "Show stores" as a link into Territories.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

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
import { territoriesHref } from '@/lib/sa-territories/dashboard-links'
import { TERRITORY_CLIENTS } from '@/lib/sa-territories/clients'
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
beforeEach(() => {
  __resetUrlParamsOptimistic()
  window.history.replaceState(null, '', PATH)
})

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

  // The list of these stores is on Territories: without the filter in the address the link shows every store.
  it('"Show stores" opens Territories on the stores with no shift times, carrying the trend range', () => {
    renderMcdo()
    const href = within(screen.getByRole('note')).getByRole('link', { name: 'Show stores' }).getAttribute('href')
    expect(href).toBe(territoriesHref(TERRITORY_CLIENTS.mcdo, { noWindowOnly: true }, trend.range))
    expect(href).toContain('nowindow=1')
  })
})
