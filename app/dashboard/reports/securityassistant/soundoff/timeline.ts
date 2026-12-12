// app/dashboard/reports/securityassistant/soundoff/timeline.ts
// One SA's live sound-offs around a moment — the input to the delete warning
// on the detail page and to mergeSplitSaDuty (lib/soundoff/sa-duty-timeline.ts).
// A plain module (not 'use server') so it is not its own POST endpoint.

import { compareInstants, type TimelineEntry } from '@/lib/soundoff/sa-duty-timeline'

const DAY_MS = 24 * 60 * 60 * 1000

/** Live rows for `saId` from `daysBack` days before `aroundIso` to `daysAhead` after, oldest first. */
export async function loadSaTimelineAround(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
  aroundIso: string,
  { daysBack = 3, daysAhead = 3 }: { daysBack?: number; daysAhead?: number } = {},
): Promise<{ ok: true; rows: TimelineEntry[] } | { ok: false }> {
  const at = new Date(aroundIso).getTime()
  if (Number.isNaN(at)) return { ok: false }
  // An SA files ~2-4 sound-offs a day, so a week is well under PostgREST's cap.
  const { data, error } = await supabase
    .from('sa_soundoffs')
    .select('id, type, submitted_at')
    .eq('sa_id', saId)
    .gte('submitted_at', new Date(at - daysBack * DAY_MS).toISOString())
    .lte('submitted_at', new Date(at + daysAhead * DAY_MS).toISOString())
    .is('deleted_at', null)
    .order('submitted_at', { ascending: true })
    .order('id', { ascending: true })
  if (error) return { ok: false }
  return { ok: true, rows: (data ?? []) as TimelineEntry[] }
}

/** The same ±window as loadSaTimelineAround, applied in memory to rows already read (the guarded merge re-plans on its
 *  canonical row set). Live rows only: pass rows through engineSoundoffs first if they can include trashed ones. */
export function timelineWithin(
  rows: readonly TimelineEntry[],
  aroundIso: string,
  { daysBack = 3, daysAhead = 3 }: { daysBack?: number; daysAhead?: number } = {},
): TimelineEntry[] {
  const at = new Date(aroundIso).getTime()
  if (Number.isNaN(at)) return []
  const lower = new Date(at - daysBack * DAY_MS).toISOString()
  const upper = new Date(at + daysAhead * DAY_MS).toISOString()
  return rows
    .filter((r) => compareInstants(r.submitted_at, lower) >= 0 && compareInstants(r.submitted_at, upper) <= 0)
    .map((r) => ({ id: r.id, type: r.type, submitted_at: r.submitted_at }))
}
