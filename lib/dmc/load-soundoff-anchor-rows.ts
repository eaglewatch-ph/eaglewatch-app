// Server-side read of the sound-offs that decide a displayed End's DTR work date (see soundoffs-by-guard-date.ts).
//
// The DMC / SA DTR pages load sound-offs for the detachments on screen only, but the Start an End closes (and any End
// that already closed it) may sit at ANOTHER detachment. This reads the same guards' sound-offs across ALL detachments
// for the page's widened window, with the minimum columns the pairing needs (no site, photo, location, notes or actors).
//
// Authorization (owner decision 2026-11-14 — a server-only all-site calculation): guard_soundoffs is row-scoped by RLS
// (a viewer below the admin tier reads only the rows filed at their own sites), so the viewer's own client can no longer
// see a Start filed at another site and a night End would be dated to its own day instead of the shift's day. This read
// therefore uses the service-role client (createAdminClient; server-only, never imported from a client component).
// The guard ids come from the page's already RLS-scoped displayed sound-offs, so the read widens SITES, never guards.
// The supervisors' DMC also reads its admitted sites' rostered guards, to keep a date with a sound-off from reading "Off".
// The rows come back to the calling server page ONLY to be fed to groupSoundoffsByGuardDate, which resolves work dates
// and places the DISPLAYED rows alone in cells: no out-of-scope row is rendered, placed in a cell, or sent to the
// client — only the computed date reaches the grid. `detachment_id` is deliberately not selected: the work-date rule
// has no site term, so the other-site rows carry no site at all.
//
// The McDonald's / Planet Sports sound-off pages (soundoff-page-data.ts) use the in-window read alone
// (loadSoundoffWindowRows, no lookback, for speed) under the same rule: guard ids from their RLS-scoped displayed
// sound-offs only, and the outside rows only pair a Start with its End. The page says that a filing at another store
// closes one here (guard name and shift date); no other site, time or id of those rows reaches it. A row its first read
// did not return is read again by id with the viewer's own client, so a filing made at one of the page's own stores in
// between is not called another store's; this read still selects no site.

import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { LOOKBACK_DAYS } from '@/lib/soundoff/edit-lock'
import type { DmcAnchorRow } from './soundoffs-by-guard-date'

export const ANCHOR_COLUMNS = 'id, guard_id, type, submitted_at'

/** Live sound-offs of `guardIds` at every detachment with submitted_at inside `window`, both ends inclusive.
 *  Chunked by guard id and paged; throws on error. */
export async function loadSoundoffWindowRows(
  guardIds: string[],
  window: { fromTs: string; toTs: string },
): Promise<DmcAnchorRow[]> {
  if (guardIds.length === 0) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = createAdminClient() as any
  return selectAllInChunks<DmcAnchorRow>([...new Set(guardIds)], (chunk) =>
    supabase
      .from('guard_soundoffs')
      .select(ANCHOR_COLUMNS)
      .in('guard_id', chunk)
      .is('deleted_at', null)
      .gte('submitted_at', window.fromTs)
      .lte('submitted_at', window.toTs))
}

/** Live sound-offs of `guardIds` at every detachment with submitted_at inside `window`
 *  (use `soundoffFetchWindow`), plus their live start / end rows from LOOKBACK_DAYS before the window. SQL
 *  soundoff_work_date has no lower bound, so an End whose Start predates the window must still find it (otherwise
 *  the same End is keyed to its own date on this page and to the Start's date on the previous period's page).
 *  Like the TS twin loadGuardStartEndRows (lib/soundoff/edit-lock.ts), a guard whose earliest loaded start / end row
 *  is an End also gets the latest live Start and latest live End before the lookback (limit 1 each), so a Start left
 *  open for longer than LOOKBACK_DAYS still anchors. Guards whose earliest row is a Start (or that have none) need no
 *  extra read. Chunked by guard id and paged; every read throws on error. */
export async function loadSoundoffAnchorRows(
  guardIds: string[],
  window: { fromTs: string; toTs: string },
): Promise<DmcAnchorRow[]> {
  if (guardIds.length === 0) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = createAdminClient() as any
  const ids = [...new Set(guardIds)]
  const lookbackFrom = new Date(Date.parse(window.fromTs) - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const [inWindow, before] = await Promise.all([
    loadSoundoffWindowRows(ids, window),
    // Day-offs never anchor an End, so the lookback reads only start / end. Disjoint from the window (lt fromTs).
    selectAllInChunks<DmcAnchorRow>(ids, (chunk) =>
      supabase
        .from('guard_soundoffs')
        .select(ANCHOR_COLUMNS)
        .in('guard_id', chunk)
        .in('type', ['start', 'end'])
        .is('deleted_at', null)
        .gte('submitted_at', lookbackFrom)
        .lt('submitted_at', window.fromTs)),
  ])
  const loaded = [...before, ...inWindow]

  // A guard needs the older read when its earliest loaded End has no STRICTLY earlier loaded Start (a Start at the
  // same instant does not anchor it, edit-lock.ts header). Compared in ms: a tie, or a sub-ms gap, only costs an extra read.
  const earliestStart = new Map<string, number>()
  const earliestEnd = new Map<string, number>()
  for (const r of loaded) {
    if (r.type === 'day_off') continue
    const into = r.type === 'start' ? earliestStart : earliestEnd
    const ms = Date.parse(r.submitted_at)
    if (!(ms >= (into.get(r.guard_id) ?? Infinity))) into.set(r.guard_id, ms)
  }
  const openEnded = [...earliestEnd].filter(([guardId, endMs]) => !((earliestStart.get(guardId) ?? Infinity) < endMs)).map(([guardId]) => guardId)
  const older = await Promise.all(
    openEnded.flatMap((guardId) =>
      (['start', 'end'] as const).map(async (type) => {
        const { data, error } = await supabase
          .from('guard_soundoffs')
          .select(ANCHOR_COLUMNS)
          .eq('guard_id', guardId)
          .eq('type', type)
          .is('deleted_at', null)
          .lt('submitted_at', lookbackFrom)
          .order('submitted_at', { ascending: false })
          .limit(1)
        if (error || !Array.isArray(data)) throw new Error('Sound-off anchor read failed')
        return data as DmcAnchorRow[]
      }),
    ),
  )
  return [...older.flat(), ...loaded]
}
