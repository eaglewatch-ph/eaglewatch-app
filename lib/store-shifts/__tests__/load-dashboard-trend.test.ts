import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SnapshotRow } from '../snapshot-rows'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))
// vi.mock factories are hoisted above top-level consts, so the mocks come from vi.hoisted
// (same pattern as lib/dashboard/actions/__tests__/shift-mix-live.test.ts).
const m = vi.hoisted(() => ({
  loadShiftTrend: vi.fn(async (..._args: unknown[]) => []),
  loadEarliestSnapshotDate: vi.fn(async (..._args: unknown[]) => '2026-09-01' as string | null),
  buildSnapshotRows: vi.fn(),
}))
vi.mock('../load-shift-rollup', () => ({ loadShiftTrend: m.loadShiftTrend, loadEarliestSnapshotDate: m.loadEarliestSnapshotDate }))
vi.mock('../snapshot-rows', () => ({ buildSnapshotRows: m.buildSnapshotRows }))

import { loadTrendHistory, withLivePoint } from '../load-dashboard-trend'
import { pointFromSnapshotRow } from '../trend-series'
import { MCDO_CONFIG } from '../clients'

const { loadShiftTrend, loadEarliestSnapshotDate, buildSnapshotRows } = m

// Non-empty and valid, so a removed date guard shows up as a non-empty `live`.
const SNAP_ROW: SnapshotRow = {
  snapshot_date: '2026-10-06', client_name: 'McDonalds', region: 'Combined',
  total_posts: 40, day_posts: 25, night_posts: 15, man_hours: 480, auth_man_hours: 500,
  net_relievers: 3, distinct_stores: 12, vacancies: 2, dq_count: 1,
  auth_day_posts: 26, auth_night_posts: 16, auth_posts: 42,
}

beforeEach(() => {
  vi.clearAllMocks()
  buildSnapshotRows.mockReturnValue([SNAP_ROW])
})

describe('loadTrendHistory', () => {
  it('reads the normalised range for all regions', async () => {
    const h = await loadTrendHistory({}, MCDO_CONFIG, { from: '2026-09-10', to: '2026-10-06' })
    expect(loadShiftTrend).toHaveBeenCalledWith({}, MCDO_CONFIG, { from: '2026-09-10', to: '2026-10-06', regions: 'all' })
    expect(h).toMatchObject({ range: { from: '2026-09-10', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01' })
  })

  it('clamps a from before the first snapshot and says so', async () => {
    const h = await loadTrendHistory({}, MCDO_CONFIG, { from: '2026-08-01', to: '2026-10-06' })
    expect(h.range.from).toBe('2026-09-01')
    expect(h.clampedToEarliest).toBe(true)
    // the clamped bound is what is READ, not just what is reported
    expect(loadShiftTrend).toHaveBeenCalledWith({}, MCDO_CONFIG, { from: "2026-09-01", to: "2026-10-06", regions: "all" })
  })

  it('skips the read when there is no snapshot yet', async () => {
    loadEarliestSnapshotDate.mockResolvedValueOnce(null)
    const h = await loadTrendHistory({}, MCDO_CONFIG, {})
    expect(loadShiftTrend).not.toHaveBeenCalled()
    expect(h.points).toEqual([])
  })
})

describe('withLivePoint', () => {
  const hist = {
    range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01',
    adjusted: false, clampedToEarliest: false, points: [],
  }

  it('adds the converted live point when the range ends today AND the rollup is today', () => {
    const t = withLivePoint(hist, { refDate: '2026-10-06' } as never, 'McDonalds')
    expect(buildSnapshotRows).toHaveBeenCalledWith({ refDate: '2026-10-06' }, 'McDonalds')
    expect(t.live).toEqual([pointFromSnapshotRow(SNAP_ROW)])
    expect(t.live).toHaveLength(1)
  })

  it('no live point when the range ends before today', () => {
    const t = withLivePoint({ ...hist, range: { ...hist.range, to: '2026-10-05' } }, { refDate: '2026-10-06' } as never, 'McDonalds')
    expect(t.live).toEqual([])
    expect(buildSnapshotRows).not.toHaveBeenCalled()
  })

  it('no live point when the rollup is not today', () => {
    const t = withLivePoint(hist, { refDate: '2026-10-05' } as never, 'McDonalds')
    expect(t.live).toEqual([])
    expect(buildSnapshotRows).not.toHaveBeenCalled()
  })
})
