// lib/store-shifts/man-hour-rows.ts
//
// The Contracted man-hours table on the Store Shifts Dashboards (page + PDF) joins two sets of regions: the
// SCHEDULED side is today's non-terminated stores, the AUTHORIZED side is the as-of cohort (which, on a past
// date, can include a store closed since, in a region where no current store sits). Joining from the scheduled
// list alone would drop that region's row while its hours still count in Combined — so the row list is the UNION.
// Pure + client-safe; one implementation so the page and the PDF cannot diverge.
import { buildRegionOrder } from './clients'
import type { ManHourCell } from './manpower-rollup'

export interface ManHourRegionCell { region: string; cell: ManHourCell }
export interface ManHourRow { region: string; scheduled: ManHourCell; authorized: ManHourCell }

const ZERO: ManHourCell = { day: 0, night: 0, total: 0 }

/** Rows for every region present on either side: config regions first (in config order), then any other region
 *  in first-seen order (scheduled list before authorized), `Combined` last. A side with no cell for a region reads 0.
 *  A config region neither side carries gets no row — in practice the rollup already emits every config region. */
export function mergeManHourRows(
  configRegions: string[],
  scheduled: ManHourRegionCell[],
  authorized: ManHourRegionCell[],
): ManHourRow[] {
  const sched = new Map(scheduled.map((m) => [m.region, m.cell]))
  const auth = new Map(authorized.map((m) => [m.region, m.cell]))
  const present = [...scheduled, ...authorized].map((m) => m.region).filter((r) => r !== 'Combined')
  // buildRegionOrder appends 'Combined' itself; feed it only the regions actually present so a config region
  // with no data on either side does not invent a 0/0 row.
  const inConfig = configRegions.filter((r) => present.includes(r))
  return buildRegionOrder(inConfig, present.map((region) => ({ region }))).map((region) => ({
    region,
    scheduled: sched.get(region) ?? ZERO,
    authorized: auth.get(region) ?? ZERO,
  }))
}
