// The McDonald's coverage note's "Undo" of a fill must survive the refresh after a FULL fill: the server
// then sends dq=[] and fixContext=null (it loads the context only while the DQ list is non-empty), and the
// note's dialog — which owns the Undo token — must stay mounted for an editor.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { backfill, undo } = vi.hoisted(() => ({ backfill: vi.fn(), undo: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/store-shifts',
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({ HealthBarChart: () => null }))
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({ HealthLineChart: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: backfill, undoBackfillDutyWindows: undo,
}))
vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({
  clearDutyWindow: vi.fn(), undoClearDutyWindow: vi.fn(),
  terminateDetachmentFromDq: vi.fn(), undoTerminateDetachmentFromDq: vi.fn(),
}))

import StoreShiftsClient, { type SummaryView } from '../StoreShiftsClient'
import { buildAuthView } from '@/lib/store-shifts/auth-view'
import type { DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import type { ShiftConfidence } from '@/lib/store-shifts/evidence-strength'
import type { DqItem, ManpowerAgg, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

beforeEach(() => vi.clearAllMocks())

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

const conf = (): ShiftConfidence => ({ starts: 20, startShare: 0.9, ends: 0, endShare: null, lastDate: '2026-10-04', endBasis: 'rate', tier: 'strong', lateShare: 0, weekendStartHour: null })
const fixContext: DqFixContext = {
  fixes: {}, driftingStores: {}, today: '2026-10-06',
  backfill: { f: { detId: 'f', missing: { day: true, night: false }, day: { start: '06:00', end: '18:00' }, night: null, evidence: { day: conf() }, strength: 'strong' } },
}

function ui(dq: DqItem[], ctx: DqFixContext | null) {
  return (
    <StoreShiftsClient
      summary={summary} stores={STORES} dq={dq} agg={agg} auth={auth} authAdjusted={false} trend={trend}
      shiftCounts={{} as never} canEditMasterLists canViewEmployees={false} canEditClients={false} canViewDetachments={false}
      fixContext={ctx}
    />
  )
}

describe('StoreShiftsClient — Undo after a full fill', () => {
  it('keeps the note\'s "Undo" of a fill when the refresh arrives with dq=[] and fixContext=null', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, undo: { token: 'tok-A' } })
    undo.mockResolvedValue({ ok: true, applied: 1, skipped: 0 })
    const { rerender } = render(ui(DQ, fixContext))
    await userEvent.click(within(screen.getByRole('note')).getByRole('button', { name: 'Fill shift times' }))
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledTimes(1)

    rerender(ui([], null))   // what router.refresh() produces once the fill emptied the DQ list
    await userEvent.click(screen.getByRole('button', { name: 'Undo fill of 1 store' }))
    expect(undo).toHaveBeenCalledWith({ token: 'tok-A' })
  })
})
