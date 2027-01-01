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
// The guard ids come from what the page itself read through the viewer's row-secured client for the sites on screen: its
// displayed sound-offs and, on the DTR grids, its DTR entries too (anchorGuardIds), so the read widens SITES, never guards.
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
// A duty closed days late (#651) has its End past the window. loadLateClosingEnds finds it with a service-role read of the
// same kind (same guards, all sites, same columns): its Ends only date and count. loadShownLateEnds then re-reads
// those ids with the VIEWER's own client and keeps the detachments on screen; only its rows may be shown, never an anchor row.

import { createAdminClient } from '@/lib/supabase/admin'
import { CHUNK_CONCURRENCY, runWindowed, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { phtDateOf } from '@/lib/datetime/pht'
import { LOOKBACK_DAYS, parseMicros } from '@/lib/soundoff/edit-lock'
import { soundoffFetchWindow, type DmcAnchorRow, type DmcSoundoffLike } from './soundoffs-by-guard-date'

export const ANCHOR_COLUMNS = 'id, guard_id, type, submitted_at'

/** The guards a DTR grid looks up: those of its displayed sound-offs, plus those of every DTR entry it shows. A duty closed
 *  days late (#682) may leave only the DTR entry on screen (the Start was filed at another site, the End after the window),
 *  and that entry may hold no time: at a DAR-owned site an absence or day-off stays without one and the sound-off is not
 *  written into it. Both lists MUST be what the page read through the viewer's own row-secured client for the sites on
 *  screen: the lookup below is a service-role read. */
export function anchorGuardIds(
  soundoffs: readonly { guard_id: string }[],
  entries: readonly { guard_id: string }[],
): string[] {
  return [...new Set([...soundoffs, ...entries].map((r) => r.guard_id))]
}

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

/** The Ends filed AFTER the fetch window that close a duty the window shows as open. `anchorRows` are
 *  loadSoundoffAnchorRows's. Looked up only for a guard whose latest loaded start / end row is a Start dated inside the
 *  period (a later Start is open at the window's edge too, but no cell or count of this period shows it). One query per guard
 *  for their live start / end rows after the window, so the answer comes from one database state: every End at the first such
 *  instant (two Ends can share it at different sites; an End tied with the next Start still closes the earlier duty), and
 *  none when only a Start is there. No query while the window is still running at `nowMs` (the request time). Every read
 *  throws on error. */
export async function loadLateClosingEnds(
  anchorRows: readonly DmcAnchorRow[],
  periodStart: string,
  periodEnd: string,
  nowMs: number,
): Promise<DmcAnchorRow[]> {
  const { toTs } = soundoffFetchWindow(periodStart, periodEnd)
  if (nowMs <= Date.parse(toTs)) return []
  // Each guard's latest instant, and the Start at it if there is one (a tie with an End still looks ahead).
  const latest = new Map<string, { us: number; startAt: string | null }>()
  for (const r of anchorRows) {
    const us = r.type === 'day_off' ? null : parseMicros(r.submitted_at)
    if (us === null) continue
    const startAt = r.type === 'start' ? r.submitted_at : null
    const seen = latest.get(r.guard_id)
    if (!seen || us > seen.us) latest.set(r.guard_id, { us, startAt })
    else if (us === seen.us && startAt) seen.startAt = startAt
  }
  const open = [...latest].filter(([, { startAt }]) => {
    if (!startAt) return false
    const date = phtDateOf(startAt)
    return date >= periodStart && date <= periodEnd
  }).map(([guardId]) => guardId)
  if (open.length === 0) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = createAdminClient() as any
  const ends = await runWindowed(open, CHUNK_CONCURRENCY, async (guardId) => {
    const { data, error } = await supabase
      .from('guard_soundoffs')
      .select(ANCHOR_COLUMNS)
      .eq('guard_id', guardId)
      .in('type', ['start', 'end'])
      .is('deleted_at', null)
      .gt('submitted_at', toTs)
      .order('submitted_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(4) // room for rows tied on the first instant
    if (error || !Array.isArray(data)) throw new Error('Late sound-off read failed')
    const rows = data as DmcAnchorRow[]
    const firstUs = rows.length > 0 ? parseMicros(rows[0].submitted_at) : null
    return rows.filter((r) => r.type === 'end' && parseMicros(r.submitted_at) === firstUs)
  })
  return ends.flat()
}

/** The late Ends a grid may SHOW: read again by id through the viewer's own client (row security applies, as for every
 *  other displayed sound-off) and kept only at the detachments on screen. Throws on a failed read. */
export async function loadShownLateEnds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  viewerClient: any,
  lateEnds: readonly DmcAnchorRow[],
  detachmentIds: readonly string[],
): Promise<(DmcSoundoffLike & { detachment_id: string })[]> {
  const rows = await selectAllInChunks<DmcSoundoffLike & { detachment_id: string }>(
    lateEnds.map((r) => r.id),
    (chunk) =>
      viewerClient
        .from('guard_soundoffs')
        .select('id, guard_id, detachment_id, type, submitted_at')
        .in('id', chunk)
        .is('deleted_at', null),
  )
  const shown = new Set(detachmentIds)
  return rows.filter((r) => shown.has(r.detachment_id))
}
