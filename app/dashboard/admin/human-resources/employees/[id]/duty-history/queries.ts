// Duty History tab queries. Three reads in parallel:
//   - dtr_entries for the year → per-day status (work_date / guard_id /
//     status + is_undertime). Status is mapped to the helper's union.
//   - every dtr_entries work_date + status for this guard → the year strip,
//     and the `present` dates the leave-window rule needs (see below), each with
//     its site's filing start date (no unfiled day off before it)
//   - acknowledged leave movements → the leave overlay
//
// Schema notes for the next reader:
//   - dtr_entries.work_date (NOT `date`)
//   - dtr_entries.guard_id  (NOT `employee_id`)
//   - dtr_entries.status only carries `present` / `day_off`; undertime
//     lives in the is_undertime boolean.
//   - Leave days come from guard_movement_reports, not dtr_entries — on prod
//     `dtr_entries.status` has ZERO `leave` rows, and 97.4% of real leave
//     guard-days have no dtr row at all. `buildPerDay` therefore manufactures
//     the missing days rather than tagging only the rows fetched here; the
//     period summary then counts them toward days-off, as its header always
//     said it would.
//
// The `present` dates feeding the window rule are deliberately NOT clipped to
// the selected year: a leave window ends at the first duty day filed on or
// after it started, and that day is often in the following year. Clipping it
// would leave a December leave running to the end of the calendar.

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { REST_CREDITING_LEAVE_TYPES, type LeaveMovement } from '@/lib/movements/leave-window'
import { buildPerDay, filingStartsByDutyDate, type DtrDayRow, type DutyDateRow } from '@/lib/duty-history/per-day'
import type { DtrPerDay, DetMeta } from '@/lib/duty-history/period-summary'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { readFailed } from '../read-status'

export type DutyHistoryData = {
  perDay: DtrPerDay[]
  detByDay: Record<string, DetMeta | null>
  availableYears: number[]
}

export async function loadDutyHistory(guardId: string, year: number): Promise<DutyHistoryData> {
  const supabase = await createClient()
  const first = `${year}-01-01`
  const last  = `${year}-12-31`

  const [yearDateRows, dayRows, leaveRes] = await Promise.all([
    // Page through ALL of this guard's dtr rows — PostgREST caps any single
    // request at 1000 rows, so the old .limit(5000) silently truncated a
    // long-tenured guard's history; with the work_date-desc sort that dropped
    // their EARLIEST years from the year strip. We read work_date + status (to
    // derive distinct years, and the `present` dates that close a leave
    // window) plus the site's filing start date, so the payload stays narrow.
    // (.order('id') gives offset paging a stable total order alongside the
    // work_date sort.)
    fetchAllRows<DutyDateRow>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('dtr_entries')
        .select('work_date, status, detachments!detachment_id(dtr_filing_start_date)')
        .eq('guard_id', guardId)
        .order('work_date', { ascending: false })
        .order('id', { ascending: true })),
    // The year's day rows, paged: a failed page throws (never a silent short year). One row per guard and day, so a year is at most 366 rows.
    fetchAllRows<{
      work_date: string
      status: string | null
      is_undertime: boolean | null
      detachment: { id?: string; name?: string; client?: { name?: string } | null } | null
    }>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('dtr_entries')
        .select(`
          work_date, status, is_undertime,
          detachment:detachments!detachment_id(id, name, client:clients(name))
        `)
        .eq('guard_id', guardId)
        .gte('work_date', first)
        .lte('work_date', last)
        .order('work_date', { ascending: true })),
    // Unbounded on date for the same reason as the duty dates above: a leave
    // that starts in December covers days in January. Mirrors the filter
    // DutyPatternPanel uses so the two tabs cannot disagree.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_movement_reports')
      .select('effective_date, expected_return')
      .eq('guard_id', guardId)
      .in('movement_type', REST_CREDITING_LEAVE_TYPES as unknown as string[])
      .eq('review_status', 'acknowledged'),
  ])
  if (readFailed(leaveRes)) throw leaveRes.error ?? new Error('leave read did not reach the server')

  const detByDay: Record<string, DetMeta | null> = {}
  const dtrRows: DtrDayRow[] = []
  for (const r of dayRows) {
    dtrRows.push({ work_date: r.work_date, status: r.status, is_undertime: r.is_undertime })
    detByDay[r.work_date] = r.detachment && r.detachment.id && r.detachment.name
      ? { id: r.detachment.id, name: r.detachment.name, clientName: r.detachment.client?.name ?? null }
      : null
  }

  const dutyDates = yearDateRows
    .filter((r) => r.status === 'present' && r.work_date)
    .map((r) => r.work_date)
    .sort()

  // Today in PHT (UTC+8), matching DutyHistoryTab's future-period filter. An
  // open-ended leave has no window end, so without this the overlay would
  // paint every remaining day of the year as leave.
  const todayPht = getRequestTodayPHT()

  const perDay = buildPerDay({
    dtrRows,
    leaveMovements: (leaveRes.data ?? []) as LeaveMovement[],
    dutyDates,
    filingStarts: filingStartsByDutyDate(yearDateRows),
    firstIso: first,
    throughIso: todayPht < last ? todayPht : last,
  })

  const yearSet = new Set<number>()
  for (const r of yearDateRows) {
    if (r.work_date) yearSet.add(Number(r.work_date.slice(0, 4)))
  }
  const availableYears = Array.from(yearSet).sort((a, b) => b - a)

  return { perDay, detByDay, availableYears: availableYears.length > 0 ? availableYears : [year] }
}
