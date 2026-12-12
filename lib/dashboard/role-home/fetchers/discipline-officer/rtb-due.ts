import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createAdminClient } from '@/lib/supabase/admin'

export type RtbDueRow = {
  id: string
  blotter: string | null
  guardName: string
  rtbDate: string
}

/**
 * Pure predicate — returns true when an IAS suspension's return-to-base date
 * is today, overdue, or within `lookaheadDays` of today.
 *
 * Comparison: rtbDate.slice(0,10) <= addDaysPHT(today, lookaheadDays)
 *   - today:          true  (due today counts)
 *   - within window:  true  (upcoming)
 *   - past:           true  (overdue)
 *   - beyond window:  false
 */
export function isRtbDue(
  rtbDate: string | null,
  today: string,
  lookaheadDays = 7,
): boolean {
  if (!rtbDate) return false
  return rtbDate.slice(0, 10) <= addDaysPHT(today, lookaheadDays)
}

/**
 * Guards whose suspension RTB date is today, overdue, or within the lookahead
 * window. Uses the service-role client so RLS doesn't suppress rows.
 *
 * Mirrors the guard-name batch-resolution pattern from stalled-discipline.ts.
 */
export async function getRtbDue(
  lookaheadDays = 7,
): Promise<{ count: number; rows: RtbDueRow[] }> {
  const today = getRequestTodayPHT()
  const horizon = addDaysPHT(today, lookaheadDays)

  const sb = createAdminClient() as any

  const { data, error } = await sb
    .from('ias_records')
    .select('id, blotter_case_no, rtb_date, guard_id')
    .eq('action_taken', 'suspension')
    .eq('post_suspension_action', 'return')
    .is('voided_at', null)
    .not('rtb_date', 'is', null)
    .lte('rtb_date', horizon)
    .order('rtb_date', { ascending: true })
    .range(0, 49) // cap at 50 DB rows; we expose 8 to the UI

  if (error || !data) return { count: 0, rows: [] }

  const rawRows = data as {
    id: string
    blotter_case_no: string | null
    rtb_date: string
    guard_id: string | null
  }[]

  // Batch-resolve guard names (≤50 ids, matching stalled-discipline.ts pattern).
  const guardIds = [...new Set(rawRows.map((r) => r.guard_id).filter(Boolean))] as string[]
  const guardMap = new Map<string, string>()
  if (guardIds.length > 0) {
    const { data: guards } = await sb
      .from('employees')
      .select('id, full_name')
      .in('id', guardIds)
    for (const g of guards ?? []) guardMap.set(g.id, g.full_name ?? '—')
  }

  const rows: RtbDueRow[] = rawRows.slice(0, 8).map((r) => ({
    id: r.id,
    blotter: r.blotter_case_no,
    guardName: r.guard_id ? (guardMap.get(r.guard_id) ?? '—') : '—',
    rtbDate: r.rtb_date,
  }))

  return { count: rawRows.length, rows }
}
