// lib/store-shifts/load-dashboard-trend.ts
//
// Server half of the Dashboard's date range (spec §6): normalise the requested
// ?from/?to against [first snapshot, today PHT], read the history, and — when
// the range ends today — add the live point built by the SAME function the
// nightly job uses (buildSnapshotRows), so "Today (live)" is in snapshot units.
import 'server-only'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadShiftTrend, loadEarliestSnapshotDate } from './load-shift-rollup'
import { normalizeRange } from './date-range'
import { buildSnapshotRows, type SnapshotSource } from './snapshot-rows'
import { pointFromSnapshotRow, type TrendPoint } from './trend-series'
import type { ClientShiftConfig } from './clients'

export interface DashboardTrend {
  range: { from: string; to: string }
  today: string
  earliest: string | null
  adjusted: boolean
  clampedToEarliest: boolean
  points: TrendPoint[]
  live: TrendPoint[]
}

export async function loadTrendHistory(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  config: ClientShiftConfig,
  raw: { from?: string; to?: string },
): Promise<Omit<DashboardTrend, 'live'>> {
  const today = getRequestTodayPHT()
  const earliest = await loadEarliestSnapshotDate(supabase, config)
  const { from, to, adjusted, clampedToEarliest } = normalizeRange(raw.from, raw.to, { earliest, today })
  const points = earliest === null ? [] : await loadShiftTrend(supabase, config, { from, to, regions: 'all' })
  return { range: { from, to }, today, earliest, adjusted, clampedToEarliest, points }
}

export function withLivePoint(hist: Omit<DashboardTrend, 'live'>, roll: SnapshotSource, clientName: string): DashboardTrend {
  const live = hist.range.to === hist.today && roll.refDate === hist.today
    ? buildSnapshotRows(roll, clientName).map(pointFromSnapshotRow)
    : []
  return { ...hist, live }
}
