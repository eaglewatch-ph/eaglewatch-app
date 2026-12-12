export interface RegionSubRowInput {
  region: string
  area: string | null
  dayWindow: string | null
  nightWindow: string | null
}

export interface RegionSubRow {
  area: string
  dayPosts: number
  nightPosts: number
  totalPosts: number
}

/**
 * Break one folded region (e.g. McDo "Region 3") into per-raw-area sub-rows.
 * Counts day/night posts by window presence — matches how the matrix counts posts.
 * Stores in a different region, or with no window on either shift, are excluded.
 */
export function buildRegionSubRows(stores: RegionSubRowInput[], region: string): RegionSubRow[] {
  const byArea = new Map<string, RegionSubRow>()
  for (const s of stores) {
    if (s.region !== region) continue
    const hasDay = s.dayWindow != null
    const hasNight = s.nightWindow != null
    if (!hasDay && !hasNight) continue
    const key = s.area ?? 'Unspecified'
    const row = byArea.get(key) ?? { area: key, dayPosts: 0, nightPosts: 0, totalPosts: 0 }
    if (hasDay) row.dayPosts += 1
    if (hasNight) row.nightPosts += 1
    row.totalPosts = row.dayPosts + row.nightPosts
    byArea.set(key, row)
  }
  return [...byArea.values()].sort((a, b) => b.totalPosts - a.totalPosts || a.area.localeCompare(b.area))
}

export interface RegionManHourScheduledInput { region: string; area: string | null; dayHours: number | null; nightHours: number | null }
export interface RegionManHourAuthorizedInput { region: string; area: string | null; authManHoursDay: number; authManHoursNight: number }

export interface RegionManHourSubRow {
  area: string
  scheduled: number
  authorized: number
}

/**
 * Break one folded region's man-hours into per-raw-area sub-rows. Scheduled (dayHours+nightHours window basis)
 * comes from today's stores and Authorized (authManHoursDay+authManHoursNight) from the as-of cohort — aggregated
 * independently and joined by area, so each column sums exactly to its parent row even when the two store sets
 * differ (a store opened since / closed since).
 * Areas where both scheduled and authorized are 0 are omitted (nothing to show).
 */
export function buildRegionManHourSubRows(
  scheduled: RegionManHourScheduledInput[],
  authorized: RegionManHourAuthorizedInput[],
  region: string,
): RegionManHourSubRow[] {
  const byArea = new Map<string, RegionManHourSubRow>()
  const rowFor = (area: string | null) => {
    const key = area ?? 'Unspecified'
    const row = byArea.get(key) ?? { area: key, scheduled: 0, authorized: 0 }
    byArea.set(key, row)
    return row
  }
  for (const s of scheduled) if (s.region === region) rowFor(s.area).scheduled += (s.dayHours ?? 0) + (s.nightHours ?? 0)
  for (const s of authorized) if (s.region === region) rowFor(s.area).authorized += s.authManHoursDay + s.authManHoursNight
  return [...byArea.values()]
    .filter((r) => r.scheduled !== 0 || r.authorized !== 0)
    .sort((a, b) => b.scheduled - a.scheduled || a.area.localeCompare(b.area))
}
