// lib/store-shifts/snapshot-rows.ts
//
// The ONE definition of a shift-mix snapshot row. The nightly cron
// (shift-snapshot.ts) upserts these; the Dashboard builds its "Today (live)"
// trend point from the same function over the already-loaded rollup, so the
// live point is in exactly the snapshot's unit for every column and region.
// Type-only imports: this module must stay importable from the page, the
// cron and vitest (shift-snapshot.ts is server-only + imports the admin client).
import type { ShiftRollup } from './load-shift-rollup'

export interface SnapshotRow {
  snapshot_date: string
  client_name: string
  region: string
  /** store-shifts (one per store × shift with a post) — NOT authorized guards */
  total_posts: number
  day_posts: number
  night_posts: number
  /** scheduled (window) man-hours / day */
  man_hours: number
  /** IDOF-authorized man-hours / day, rounded */
  auth_man_hours: number
  net_relievers: number
  distinct_stores: number
  vacancies: number
  dq_count: number
  /** authorized guards (Σ authDayToday / authNightToday) — stamped from 2026-10-05 */
  auth_day_posts: number
  auth_night_posts: number
  auth_posts: number
}

export type SnapshotSource = Pick<ShiftRollup, 'refDate' | 'summary' | 'agg' | 'perStore' | 'dq'>

function sumCells(
  reg: { byHours: Map<number, { day: number; night: number }> } | undefined,
  shift: 'day' | 'night',
): number {
  if (!reg) return 0
  let n = 0
  for (const c of reg.byHours.values()) n += c[shift]
  return n
}

export function buildSnapshotRows(roll: SnapshotSource, clientName: string): SnapshotRow[] {
  const { summary, agg, perStore, dq } = roll
  // Mirror the matrix's region set (config regions + any data-discovered
  // fallback like PS 'Other', then Combined) so a snapshot never silently drops
  // a region the live page shows.
  return summary.regions.map(({ region }) => {
    const reg = summary.regions.find((r) => r.region === region)
    const day = sumCells(reg, 'day')
    const night = sumCells(reg, 'night')
    const inRegion = (r: { region: string }) => region === 'Combined' || r.region === region
    const stores = perStore.filter(inRegion)
    // Stores that emit at least one authorized post (window OR IDOF basis) — a
    // window-only test undercounts a fallback-basis client (PS).
    const distinct = stores.filter((s) => s.basis !== 'none').length
    const vacancies = stores.reduce((a, s) => a + s.vacancies, 0)
    const authDay = stores.reduce((a, s) => a + (s.authDayToday || 0), 0)
    const authNight = stores.reduce((a, s) => a + (s.authNightToday || 0), 0)
    return {
      snapshot_date: roll.refDate,
      client_name: clientName,
      region,
      total_posts: day + night,
      day_posts: day,
      night_posts: night,
      man_hours: agg.manHours.find((m) => m.region === region)?.cell.total ?? 0,
      auth_man_hours: Math.round(agg.authManHours.find((m) => m.region === region)?.cell.total ?? 0),
      net_relievers: agg.relievers.find((r) => r.region === region)?.cell.total ?? 0,
      distinct_stores: distinct,
      vacancies,
      dq_count: dq.filter((d) => region === 'Combined' || d.region === region).length,
      auth_day_posts: authDay,
      auth_night_posts: authNight,
      auth_posts: authDay + authNight,
    }
  })
}
