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
//     the new detachment owns the rest. A transfer is therefore in the
//     calendar only when its date falls inside the horizon
//     (today <= start_date <= horizon_end): an old transfer has no bar in
//     the window, so it must not be a row (and must not use up the cap).
//   - For VL / Swap-DO / Consec-DO with end_date, the overlap rule is:
//     start_date <= horizon_end AND end_date >= horizon_start.
//   - An optional request-type filter narrows the read (the page's ?type=).
//   - The read is capped at CALENDAR_CAP bars; `truncated` says so, so the
//     page can tell the admin instead of silently dropping the rest.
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
  /** More approved bars matched than CALENDAR_CAP: only the first CALENDAR_CAP (earliest start) are shown. */
  truncated: boolean
}

export const CALENDAR_CAP = 500

/** Whether an approved request belongs in the [todayIso, horizonEndIso] calendar window (the same rule the read applies in SQL). */
export function inCalendarWindow(
  r: { request_type: string; start_date: string; end_date: string | null },
  todayIso: string,
  horizonEndIso: string,
): boolean {
  if (r.start_date > horizonEndIso) return false
  return r.request_type === 'transfer' ? r.start_date >= todayIso : (r.end_date ?? '') >= todayIso
}

// PHT today (use the noon-UTC trick to anchor the date irrespective of
// the host's actual TZ — same pattern used throughout the codebase).
export async function getCalendarData(
  detachmentId: string | null,
  daysAhead: number = 30,
  requestType: string | null = null,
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
    // Still running (end_date >= today), or a transfer dated today or later. Transfers have no end_date, so an old
    // transfer would otherwise match forever. PostgREST's `.or()` expresses the disjunction server-side.
    .or(`and(request_type.neq.transfer,end_date.gte.${todayIso}),and(request_type.eq.transfer,start_date.gte.${todayIso})`)
    .order('start_date', { ascending: true })
    // Unique tiebreak: rows sharing a date at the cap boundary must come back as the same subset on every read.
    .order('id', { ascending: true })
    // One more than the cap: the extra row is how we know the read was cut short.
    .limit(CALENDAR_CAP + 1)

  if (detachmentId) q = q.eq('detachment_id', detachmentId)
  if (requestType) q = q.eq('request_type', requestType)

  const { data, error } = await q
  if (error) throw new Error(error.message)

  // Bucket bars per guard. Preserve first-seen guard order (matches
  // start_date ASC ordering already imposed by the query).
  const map = new Map<string, CalendarRow>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fetched = (data ?? []) as any[]
  const truncated = fetched.length > CALENDAR_CAP
  for (const r of fetched.slice(0, CALENDAR_CAP).filter((x) => inCalendarWindow(x, todayIso, horizonEndIso))) {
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

  return { rows, days, todayIso, truncated }
}
