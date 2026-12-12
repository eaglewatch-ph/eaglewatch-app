// lib/dmc/home-store-dayoffs.ts
//
// A no-post Day-Off DTR cell has dtr_entries.detachment_id NULL and store_id = the guard's HOME store
// (migration 20270112100400, #2669). The supervisor DTR grids read `.in('detachment_id', ...)`, so such a cell
// matched neither its old site nor its home site (#2950). Owner decision 2026-12-04: show it in the guard's row
// under the site the home store belongs to (stores.detachment_id), READ-ONLY: the row has no post, so every
// edit / confirm / amend path (all keyed on the block's detachment) must not see it as that site's cell.
//
// Shared by the McDonald's and Planet Sports DTR pages and the raw export: ONE database function (dtr_entries_with_home_store_dayoffs,
// migration 20270118130200) returns the sites' own entries AND the no-post Day-Offs homed at them in one statement = one snapshot, with no
// chunking and no paging (chunked, paged requests are separate snapshots: an entry flipping between the two forms, a store moving site, or a
// row leaving the result between two offset pages could be dropped or doubled). `splitSiteAndHomeStoreEntries` sorts its rows into own /
// placed, `withHomeStoreDayOffs` merges the placed ones into a site's guard-by-date map.

import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/** What placing needs from a dtr_entries row. */
export type HomeStoreDayOffRow = {
  guard_id: string
  store_id: string | null
  work_date: string
}

/** A row placed under a site. `homeStoreReadOnly` is what buildDmcDayCell turns into `cell.readOnly`. */
export type PlacedHomeStoreDayOff<T extends HomeStoreDayOffRow> = { detachmentId: string; entry: T & { homeStoreReadOnly: true } }

/** Placed rows grouped detachment -> guard -> work date. */
export function groupPlacedByDetachment<T extends HomeStoreDayOffRow>(
  placed: readonly PlacedHomeStoreDayOff<T>[],
): Map<string, Map<string, Map<string, PlacedHomeStoreDayOff<T>['entry']>>> {
  const out = new Map<string, Map<string, Map<string, PlacedHomeStoreDayOff<T>['entry']>>>()
  for (const { detachmentId, entry } of placed) {
    if (!out.has(detachmentId)) out.set(detachmentId, new Map())
    const byGuard = out.get(detachmentId)!
    if (!byGuard.has(entry.guard_id)) byGuard.set(entry.guard_id, new Map())
    byGuard.get(entry.guard_id)!.set(entry.work_date, entry)
  }
  return out
}

/** One site's guard-by-date map plus its placed Day-Offs, as a NEW map (the inputs stay as they are). The site's own cell wins a clash. */
export function withHomeStoreDayOffs<A, B extends A>(
  own: ReadonlyMap<string, ReadonlyMap<string, A>> | undefined,
  placed: ReadonlyMap<string, ReadonlyMap<string, B>> | undefined,
): Map<string, Map<string, A>> {
  const out = new Map<string, Map<string, A>>()
  for (const [guardId, byDate] of own ?? []) out.set(guardId, new Map(byDate))
  for (const [guardId, byDate] of placed ?? []) {
    if (!out.has(guardId)) out.set(guardId, new Map())
    const merged = out.get(guardId)!
    for (const [date, row] of byDate) if (!merged.has(date)) merged.set(date, row)
  }
  return out
}

/**
 * The ids of the stores whose CURRENT site is one of `visibleIds`: exactly the home stores the database function above admits a no-post Day-Off by
 * (`s.detachment_id = any (p_detachment_ids)`, no status filter, read with the viewer's own client like the function). Feeds the grid's "new sound-offs"
 * banner so its pill counts a new no-post Day-Off only when the grid would show it (#3024). Best-effort: the banner is a hint, so a failed read logs and
 * answers [] (the pill then counts only own-site rows, as before) rather than failing the page.
 */
export async function loadHomeStoreIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  visibleIds: string[],
): Promise<string[]> {
  if (visibleIds.length === 0) return []
  try {
    const rows = await selectAllInChunks<{ id: string }>(visibleIds, (chunk) =>
      supabase.from('stores').select('id').in('detachment_id', chunk))
    return [...new Set(rows.map((r) => r.id))]
  } catch (e) {
    console.error('[dtr] load_home_store_ids failed; the new sound-offs pill counts own-site rows only', e)
    return []
  }
}

/** What the combined read needs from a row: `home_detachment_id` is the Day-Off's home store's site (only set for a row with no detachment). */
export type SiteOrHomeStoreRow = HomeStoreDayOffRow & {
  id: string
  detachment_id: string | null
  status?: string | null
}
type WithHome<T> = T & { home_detachment_id?: string | null }

/**
 * Pure: split the function's rows. Rows with a detachment in `visibleIds` are the site's own entries; NULL-detachment Day-Offs are placed
 * (read-only) under `home_detachment_id` and dropped when that site is not visible. `home_detachment_id` is stripped from what callers get.
 */
export function splitSiteAndHomeStoreEntries<T extends SiteOrHomeStoreRow>(
  rows: readonly WithHome<T>[],
  visibleIds: ReadonlySet<string>,
): { own: T[]; placed: PlacedHomeStoreDayOff<T>[] } {
  const own: T[] = []
  const placed: PlacedHomeStoreDayOff<T>[] = []
  for (const { home_detachment_id: homeDetachmentId, ...rest } of rows) {
    const row = rest as unknown as T
    if (row.detachment_id != null) {
      if (visibleIds.has(row.detachment_id)) own.push(row)
    } else if (row.status === 'day_off' && homeDetachmentId && visibleIds.has(homeDetachmentId)) {
      placed.push({ detachmentId: homeDetachmentId, entry: { ...row, homeStoreReadOnly: true } })
    }
  }
  return { own, placed }
}

/**
 * Read a client's DTR entries for `visibleIds` and the period in ONE call of the database function
 * dtr_entries_with_home_store_dayoffs: the sites' own entries AND every no-post Day-Off whose home store is at one of them, from one
 * snapshot (SECURITY INVOKER, so the row policies decide what the viewer can read). Returns one JSON array, so the 1,000-row request cap
 * and paging do not apply. Throws on a failed read, like the page's other reads.
 */
export async function loadSiteAndHomeStoreEntries<T extends SiteOrHomeStoreRow>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: { visibleIds: string[]; periodStart: string; periodEnd: string },
): Promise<{ own: T[]; placed: PlacedHomeStoreDayOff<T>[] }> {
  const { visibleIds, periodStart, periodEnd } = input
  if (visibleIds.length === 0) return { own: [], placed: [] }
  const { data, error } = await supabase.rpc('dtr_entries_with_home_store_dayoffs', {
    p_detachment_ids: visibleIds, p_from: periodStart, p_to: periodEnd,
  })
  if (error) throw error
  // Fail closed: the function always answers with an array (an empty one for no rows). A null body (the client's { data: null, error: null }
  // for an empty-body 404 / 204 or a status-0 reply) is a failed read, never "no entries": a short file must not pass for a complete one.
  if (!Array.isArray(data)) throw new Error('dtr_entries_with_home_store_dayoffs returned no rows array')
  return splitSiteAndHomeStoreEntries<T>(data as WithHome<T>[], new Set(visibleIds))
}
