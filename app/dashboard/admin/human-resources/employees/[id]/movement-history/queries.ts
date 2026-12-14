// Movement History tab queries — DB readers used by the server-rendered
// MovementHistoryTab. Two queries per page load: years-with-counts (for
// the YearTabStrip) + events for the selected year (heatmap + timeline).
//
// Schema notes:
//   - guard_movement_reports.effective_date is the canonical date column
//     (NOT `start_date` — that name doesn't exist on this table).
//   - Filter excludes cancelled rows via `review_status`.
//   - We surface detachment_id (source) and borrowed_to_detachment_id
//     so the tab can render "moved from X" / "borrowed to Y" later if
//     needed. The MVP just uses date + type.

import { createClient } from '@/lib/supabase/server'
import type { TimelineEvent } from '@/components/admin/profile/EventTimeline'
import type { SystemFiledRow } from '@/lib/movements/system-filed'
import { readFailed } from '../read-status'

export type MovementHistoryYear = {
  year: number
  count: number
}

export async function listMovementHistoryYears(guardId: string): Promise<MovementHistoryYear[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('guard_movement_reports')
    .select('effective_date')
    .eq('guard_id', guardId)
    .neq('review_status', 'cancelled')
  // A network failure can come back with no error object: still a failed read, never an empty list.
  if (readFailed(res)) throw res.error ?? new Error('movement-history read did not reach the server')
  const data = res.data
  const counts = new Map<number, number>()
  for (const r of (data ?? []) as { effective_date: string }[]) {
    if (!r.effective_date) continue
    const y = Number(r.effective_date.slice(0, 4))
    counts.set(y, (counts.get(y) ?? 0) + 1)
  }
  return Array.from(counts.entries()).sort((a, b) => b[0] - a[0]).map(([year, count]) => ({ year, count }))
}

export type MovementHistoryEvent = TimelineEvent & {
  /** [X1] who filed it, so the timeline can badge a roster-import / auto-closed-leave row. */
  systemFiled?: SystemFiledRow
  rbtd_is_discipline_case?: boolean | null
  rbtd_violation_count?: number | null
  rbtd_ias_record_id?: string | null
  ias_records?: { blotter_case_no: string | null } | null
}

export async function listMovementHistoryEvents(guardId: string, year: number): Promise<MovementHistoryEvent[]> {
  const supabase = await createClient()
  const first = `${year}-01-01`
  const last  = `${year}-12-31`
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('guard_movement_reports')
    .select(`
      id,
      movement_type,
      effective_date,
      submitted_by,
      notes,
      rbtd_is_discipline_case,
      rbtd_violation_count,
      rbtd_ias_record_id,
      ias_records!rbtd_ias_record_id(blotter_case_no)
    `)
    .eq('guard_id', guardId)
    .neq('review_status', 'cancelled')
    .gte('effective_date', first)
    .lte('effective_date', last)
    .order('effective_date', { ascending: true })
  // A network failure can come back with no error object: still a failed read, never an empty list.
  if (readFailed(res)) throw res.error ?? new Error('movement-history read did not reach the server')
  const data = res.data
  return (data ?? []).map((r: {
    id: string
    movement_type: string
    effective_date: string
    submitted_by: string | null
    notes: string | null
    rbtd_is_discipline_case: boolean | null
    rbtd_violation_count: number | null
    rbtd_ias_record_id: string | null
    ias_records: { blotter_case_no: string | null } | null
  }) => ({
    iso: r.effective_date,
    kind: r.movement_type,
    href: `/dashboard/admin/deployment/guard-movement/${r.id}`,
    systemFiled: { submitted_by: r.submitted_by, notes: r.notes, movement_type: r.movement_type },
    rbtd_is_discipline_case: r.rbtd_is_discipline_case ?? null,
    rbtd_violation_count:    r.rbtd_violation_count    ?? null,
    rbtd_ias_record_id:      r.rbtd_ias_record_id      ?? null,
    ias_records:             r.ias_records              ?? null,
  }))
}
