// "Ask SAs" in the Planet Sports Data-quality panel (follow-ups 4, Task 4): the grouped idof_no_window header
// offers it from the SAME enriched backfill sites the Fill dialog builds, and the dialog itself shows it too.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const { bulk } = vi.hoisted(() => ({ bulk: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/reports/securityassistant/planet-sports/store-shifts',
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({ HealthBarChart: () => null }))
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({ HealthLineChart: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: vi.fn(), undoBackfillDutyWindows: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({
  clearDutyWindow: vi.fn(), undoClearDutyWindow: vi.fn(),
  terminateDetachmentFromDq: vi.fn(), undoTerminateDetachmentFromDq: vi.fn(),
  notifySaAboutDqBulk: bulk,
}))

import PsStoreShiftsClient from '../PsStoreShiftsClient'
import { buildAuthView } from '@/lib/store-shifts/auth-view'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import type { BackfillSuggestion, DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import type { DqItem, ManpowerAgg } from '@/lib/store-shifts/manpower-rollup'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

const agg = {
  manHours: [], manHoursTotal: 0, authManHours: [], authManHoursTotal: 0, relievers: [], relieverTotal: 0,
  relieverByRatio: [], slotsTotal: 0, slotsFilled: 0, vacancies: 0, idofPosts: [],
} as unknown as ManpowerAgg
const matrix: BrandMatrix = { areas: [], rows: [], areaTotals: {}, grandTotal: 0, totalSites: 0 }
const auth = buildAuthView({ rollup: { agg, perStore: [] }, idofsByDet: new Map(), asOf: '2026-10-06', isToday: true })
const trend: DashboardTrend = {
  range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01', adjusted: false,
  clampedToEarliest: false, points: [], live: [],
}

const item = (detId: string, shift: 'day' | 'night' = 'day'): DqItem => ({
  detId, store: `Store ${detId}`, region: 'NCR', shift, kind: 'idof_no_window', detail: '', saRefs: [],
})
const conf = (starts: number) => ({ starts, startShare: null, ends: 0, endShare: null, lastDate: null, endBasis: 'none', tier: 'none' }) as never
const sug = (detId: string, over: Partial<BackfillSuggestion>): BackfillSuggestion => ({
  detId, missing: { day: true, night: false }, day: null, night: null, evidence: {}, strength: 'none', ...over,
})
// zero: known 0 day sound-offs (included; a day+night pair collapses to ONE group row) · some: has sound-offs (excluded)
// blind: evidence entry missing (never read as zero, excluded) · bare: no suggestion at all (excluded)
// PS is day-only, so a night-only gap is never listed.
const DQ = [item('zero'), item('zero', 'night'), item('some'), item('blind'), item('bare')]
const fixContext: DqFixContext = {
  fixes: {}, driftingStores: {}, today: '2026-10-06',
  backfill: {
    zero: sug('zero', { missing: { day: true, night: true }, evidence: { day: conf(0), night: conf(0) } }),
    some: sug('some', { evidence: { day: conf(7) }, strength: 'mixed' }),
    blind: sug('blind', { evidence: {} }),
  },
}

function renderPs(over: Partial<{ dq: DqItem[]; fixContext: DqFixContext | null; canEditMasterLists: boolean }> = {}) {
  return render(
    <PsStoreShiftsClient
      stores={[]} dq={DQ} agg={agg} matrix={matrix} authMatrix={matrix} auth={auth} authAdjusted={false}
      kpis={{ distinctStores: 0 }} trend={trend} shiftCounts={{} as never}
      canEditMasterLists canViewEmployees={false} canEditClients={false} canViewDetachments={false}
      fixContext={fixContext}
      {...over}
    />,
  )
}
const askBtn = () => screen.queryAllByRole('button', { name: /^Ask SAs about/ })

beforeEach(() => {
  vi.clearAllMocks()
  bulk.mockResolvedValue({ ok: true, sent: [], skipped: [], buckets: { already_sent: [], no_login: [], other: [], not_started: [] } })
})

describe('PsStoreShiftsClient — Ask SAs in the To fix panel', () => {
  it('the "Ask the SA" step offers Ask SAs for known zero sound-offs only, day shift only', async () => {
    renderPs()
    const btns = askBtn()
    expect(btns).toHaveLength(1)
    expect(btns[0].textContent).toBe('Ask SAs about 1 store with no sound-offs')   // zero; some / blind / bare excluded
    fireEvent.click(btns[0])
    await dialog()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    expect(bulk).toHaveBeenCalledWith({ client: 'ps', targets: [{ detId: 'zero', shift: 'day' }] })
  })

  it('is absent for a read-only viewer', () => {
    renderPs({ canEditMasterLists: false })
    expect(askBtn()).toHaveLength(0)
  })

  it('is absent when no store is missing shift times', () => {
    renderPs({ dq: [{ ...item('x'), kind: 'no_idof' }] })
    expect(askBtn()).toHaveLength(0)
  })

  it('is absent when every site\'s evidence is unavailable (no suggestion)', () => {
    renderPs({ fixContext: null })
    expect(askBtn()).toHaveLength(0)
  })

  it('the fill dialog opened from the panel shows Ask SAs too', async () => {
    renderPs()
    fireEvent.click(screen.getByRole('button', { name: 'Set several' }))
    const dlg = await screen.findByRole('dialog')
    expect(within(dlg).getByRole('button', { name: 'Ask SAs about 1 store with no sound-offs' })).toBeTruthy()
  })
})
