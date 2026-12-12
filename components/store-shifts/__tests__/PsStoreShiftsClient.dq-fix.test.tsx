// PR #1283 wired DqFixButton into the Planet Sports Data-quality panel (flat rows AND the
// grouped "missing duty windows" rows) with nothing exercising it. This renders the real PS
// client with a minimal rollup and checks the Fix buttons, their names and that they open
// the dialog. Heavy children that are irrelevant here (charts) are stubbed.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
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
import { dqFixKey, type DqFix } from '@/lib/store-shifts/dq-fix-suggest'
import type { DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import type { DqItem, ManpowerAgg } from '@/lib/store-shifts/manpower-rollup'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import { buildAuthView } from '@/lib/store-shifts/auth-view'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

const item = (over: Partial<DqItem>): DqItem => ({
  detId: 'x', store: 'x', region: 'NCR', shift: 'day', kind: 'idof_no_window', detail: '', saRefs: [], ...over,
})
const GROUPED = item({ detId: 'g1', store: 'PS Glorietta', kind: 'idof_no_window', shift: 'day', detail: 'Authorized IDOF day post but no scheduled day window' })
const FLAT = item({ detId: 'f1', store: 'PS Megamall', kind: 'night_idof_dayonly', shift: 'night', detail: 'live night post on a day-only client' })
const FLAT_TERM = item({ detId: 't1', store: 'PS Alabang', kind: 'no_idof', shift: 'day', detail: 'no windows, no IDOF' })

const fillFix: DqFix = {
  key: dqFixKey(GROUPED), detId: 'g1', store: 'PS Glorietta', shift: 'day',
  primary: { action: 'fill_window', label: 'Add day window 10:00–22:00', shift: 'day', section: 'master-lists', window: { start: '10:00', end: '22:00' } },
  alternatives: [{ action: 'terminate', label: 'Terminate store (termination date 2026-10-01)', shift: 'day', section: 'clients', endDate: '2026-10-01', slotCount: 0, expectedStatus: 'single_post' }],
  evidence: [], warnings: [], saNote: null,
}
const termFix: DqFix = {
  key: dqFixKey(FLAT_TERM), detId: 't1', store: 'PS Alabang', shift: 'day',
  primary: { action: 'terminate', label: 'Terminate store (termination date 2026-10-01)', shift: 'day', section: 'clients', endDate: '2026-10-01', slotCount: 0, expectedStatus: 'single_post' },
  alternatives: [], evidence: [], warnings: [], saNote: null,
}
const clearFix: DqFix = {
  key: dqFixKey(FLAT), detId: 'f1', store: 'PS Megamall', shift: 'night',
  primary: { action: 'clear_window', label: 'Remove the night window', shift: 'night', section: 'master-lists', expected: { start: '18:00', end: '06:00' } },
  alternatives: [], evidence: [], warnings: [], saNote: null,
}
const fixContext: DqFixContext = {
  fixes: { [dqFixKey(GROUPED)]: fillFix, [dqFixKey(FLAT)]: clearFix, [dqFixKey(FLAT_TERM)]: termFix },
  driftingStores: {}, backfill: {}, today: '2026-10-06',
}

const agg = {
  manHours: [], manHoursTotal: 0, authManHours: [], authManHoursTotal: 0, relievers: [], relieverTotal: 0,
  relieverByRatio: [], slotsTotal: 0, slotsFilled: 0, vacancies: 0, idofPosts: [],
} as unknown as ManpowerAgg
const matrix: BrandMatrix = { areas: [], rows: [], areaTotals: {}, grandTotal: 0, totalSites: 0 }
// #1282 made the client take an IDOF-as-of view and a trend; today's view over no stores is enough here.
const auth = buildAuthView({ rollup: { agg, perStore: [] }, idofsByDet: new Map(), asOf: '2026-10-06', isToday: true })
const trend: DashboardTrend = {
  range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01', adjusted: false,
  clampedToEarliest: false, points: [], live: [],
}

function renderPs(over: Partial<{ fixContext: DqFixContext | null; canEditMasterLists: boolean; canEditClients: boolean }> = {}) {
  return render(
    <PsStoreShiftsClient
      stores={[]} dq={[GROUPED, FLAT, FLAT_TERM]} agg={agg} matrix={matrix} authMatrix={matrix} auth={auth} authAdjusted={false}
      kpis={{ distinctStores: 0 }} trend={trend} shiftCounts={{} as never}
      canEditMasterLists canViewEmployees={false} canEditClients={true} canViewDetachments={false}
      fixContext={fixContext}
      {...over}
    />,
  )
}

beforeEach(() => vi.clearAllMocks())

describe('PsStoreShiftsClient — Data-quality Fix buttons', () => {
  it('a flat PS row gets a Fix button named per store and shift, and it opens the dialog', async () => {
    renderPs()
    await userEvent.click(screen.getByRole('button', { name: 'Fix PS Megamall night shift' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('PS Megamall · Night shift')).toBeTruthy()
    expect(within(dialog).getByText('Remove the night window')).toBeTruthy()
  })

  it('a grouped (missing-windows) PS row gets a Fix once the group is expanded, and it opens the dialog', async () => {
    renderPs()
    // collapsed by default: the per-site list (and its Fix) is not rendered yet
    expect(screen.queryByRole('button', { name: 'Fix PS Glorietta day shift' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /1 site missing duty windows/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Fix PS Glorietta day shift' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('PS Glorietta · Day shift')).toBeTruthy()
    expect((within(dialog).getByLabelText('Window start') as HTMLInputElement).value).toBe('10:00')
  })

  it('grouped rows render through the shared DqIssueRow: detail text, store link and Fix, in a single-column list', async () => {
    renderPs()
    await userEvent.click(screen.getByRole('button', { name: /1 site missing duty windows/ }))
    const detail = screen.getByText('Authorized IDOF day post but no scheduled day window')
    const li = detail.closest('li') as HTMLElement
    expect(within(li).getByRole('link', { name: 'PS Glorietta' }).getAttribute('href'))
      .toBe('/dashboard/reports/securityassistant/planet-sports/manpower')
    expect(within(li).getByRole('button', { name: 'Fix PS Glorietta day shift' })).toBeTruthy()
    expect(li.parentElement!.className).not.toContain('md:grid-cols-2')
  })

  it('shows no Fix buttons without a fix context (viewer cannot edit)', async () => {
    renderPs({ fixContext: null })
    await userEvent.click(screen.getByRole('button', { name: /1 site missing duty windows/ }))
    expect(screen.queryByRole('button', { name: /^Fix / })).toBeNull()
  })

  it('shows no Fix when the viewer can run none of the options (no master-lists or clients edit)', async () => {
    renderPs({ canEditMasterLists: false, canEditClients: false })
    await userEvent.click(screen.getByRole('button', { name: /1 site missing duty windows/ }))
    expect(screen.queryByRole('button', { name: /^Fix / })).toBeNull()
  })

  it('threads the server-computed today into the dialog: a flat row\'s terminate End date is capped at today', async () => {
    renderPs()
    await userEvent.click(screen.getByRole('button', { name: 'Fix PS Alabang day shift' }))
    expect((await screen.findByLabelText('Termination date') as HTMLInputElement).max).toBe('2026-10-06')
  })

  it('threads today on a grouped row too (terminate alternative inside the dialog)', async () => {
    renderPs()
    await userEvent.click(screen.getByRole('button', { name: /1 site missing duty windows/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Fix PS Glorietta day shift' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Terminate store (termination date 2026-10-01)' }))
    expect((screen.getByLabelText('Termination date') as HTMLInputElement).max).toBe('2026-10-06')
  })
})
