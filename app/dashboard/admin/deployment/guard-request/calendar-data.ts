// app/dashboard/admin/deployment/guard-request/calendar-data.ts
//
// Server-only reader for the Guard Request calendar view (tab on the
// main /guard-request page, gated by `?tab=calendar`). One query pulls
// all approved requests whose date window overlaps the [today, today+N]
// horizon for the chosen detachment, then buckets them per guard so the
// grid row builder gets a tidy { guard, bars[] } shape with no further
// lookups.
//
// Restored in Task 4.8 (feature/guard-requests-polish) after the Batch 4
// rewrite dropped the old `calendar-queries.ts`. Logic is identical; only
// the file name changed to avoid collision with the deleted path in git
// history.
//
// Notes:
//   - "Approved" only — pending/flagged/cancelled aren't shown on the
//     capacity calendar. Pending requests are still in the queue tables;
//     the calendar is for "what's locked in" planning.
//   - Transfer requests have a null end_date. We render those as a single-
//     day point bar (start_date only) — the guard moves on that date and
//     the new detachment owns the rest. Without end_date the overlap
//     filter has to be done as `start_date <= horizon_end`.
//   - For VL / Swap-DO / Consec-DO with end_date, the overlap rule is:
//     start_date <= horizon_end AND end_date >= horizon_start.
//   - The detachment is joined in so the calendar grid can render a
//     clickable detachment column linking to the manpower roster.
//
// We compute days[] (ISO strings, no times) here so the client component
// doesn't have to recompute the same horizon — its grid columns are
// driven directly by this array.

import { createClient } from '@/lib/supabase/server'
import type { RequestType } from '@/lib/guard-requests/types'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type CalendarBar = {
  request_id: string
  request_type: RequestType
  start_date: string
  end_date: string | null
  reason: string | null
}

export type CalendarRow = {
  guard_id: string
  guard_name: string
  guard_code: string | null
  detachment_id: string | null
  detachment_name: string | null
  bars: CalendarBar[]
}

export type CalendarData = {
  rows: CalendarRow[]
  days: string[]      // N ISO YYYY-MM-DD strings starting at today (PHT)
  todayIso: string
}

// PHT today (use the noon-UTC trick to anchor the date irrespective of
// the host's actual TZ — same pattern used throughout the codebase).
export async function getCalendarData(
  detachmentId: string | null,
  daysAhead: number = 30,
): Promise<CalendarData> {
  const todayIso = getRequestTodayPHT()
  const horizonEndIso = addDaysPHT(todayIso, daysAhead - 1)
  const days: string[] = []
  for (let i = 0; i < daysAhead; i++) days.push(addDaysPHT(todayIso, i))

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (supabase as any)
    .from('guard_requests')
    .select(`
      id, request_type, start_date, end_date, reason, subject_guard_id, detachment_id,
      employees!subject_guard_id ( full_name, guard_code ),
      detachments!detachment_id ( name )
    `)
    .eq('status', 'approved')
    .lte('start_date', horizonEndIso)
    // Overlap with the horizon: end_date >= today OR end_date is null
    // (Transfer rows). PostgREST's `.or()` is the cleanest way to express
    // this disjunction server-side.
    .or(`end_date.gte.${todayIso},end_date.is.null`)
    .order('start_date', { ascending: true })
    .limit(500)

  if (detachmentId) q = q.eq('detachment_id', detachmentId)

  const { data, error } = await q
  if (error) throw new Error(error.message)

  // Bucket bars per guard. Preserve first-seen guard order (matches
  // start_date ASC ordering already imposed by the query).
  const map = new Map<string, CalendarRow>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of (data ?? []) as any[]) {
    const gid: string = r.subject_guard_id
    const name: string = r.employees?.full_name ?? '(unknown)'
    const code: string | null = r.employees?.guard_code ?? null
    const detId: string | null = r.detachment_id ?? null
    const detName: string | null = r.detachments?.name ?? null
    if (!map.has(gid)) {
      map.set(gid, {
        guard_id: gid,
        guard_name: name,
        guard_code: code,
        detachment_id: detId,
        detachment_name: detName,
        bars: [],
      })
    }
    map.get(gid)!.bars.push({
      request_id: r.id,
      request_type: r.request_type,
      start_date: r.start_date,
      end_date: r.end_date,
      reason: r.reason,
    })
  }

  // Sort guards alphabetically for stable rendering — admin scans by name.
  const rows = Array.from(map.values()).sort((a, b) =>
    a.guard_name.localeCompare(b.guard_name, 'en'),
  )

  return { rows, days, todayIso }
}
