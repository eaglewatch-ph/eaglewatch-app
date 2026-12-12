// lib/augmentation/closeout-data.ts
//
// Server reader for the augmentation-report closeout panel (PR5b Task 5b-13).
// Expands the report's [report_date … end_date] window into a planned-days
// list, reads the augmenting guard's actual DTR present-days at the same
// detachment across that window, and hands both to compareCloseout
// (lib/augmentation/closeout.ts) for the matched/missed/extra verdict.
//
// Temporary-reduction reports have no augmenting guard — their "plan" is a
// planned ABSENCE, not a presence, so planned-vs-DTR comparison doesn't apply.
// Callers get `isReduction: true` and an empty DTR read (see
// CloseoutPanel.tsx, which renders a plain confirm for that case).
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT } from '@/lib/datetime/pht'
import { compareCloseout, type CloseoutComparison, type DtrPresentRow } from './closeout'

// Same default the approve RPC applies to a null report.hours when it copies
// the report into idof_entries.hours_per_day (see the RPC's INSERT column
// list, supabase/migrations/20260717170100_augmentation_rpcs.sql:45:
// `COALESCE(r.hours, 12)`) — reused here so "short hours" is judged against
// the same planned-hours figure billing was authorized on.
const DEFAULT_PLANNED_HOURS = 12

export type CloseoutReport = {
  id: string
  detachmentId: string
  detachmentName: string | null
  augmentingGuardId: string | null
  reportDate: string
  endDate: string
  reportKind: 'augmentation' | 'temporary_reduction'
  /** augmentation_reports.shift — 'day' | 'night'. Drives which dtr_entries
   *  shift spelling a present row must carry to count as evidence (see
   *  lib/augmentation/closeout.ts:dtrShiftMatchesReportShift). Reductions
   *  carry a shift value too (CHECK constraint is NOT NULL) but it's unused
   *  — see isReduction. */
  shift: 'day' | 'night'
  /** augmentation_reports.hours — planned hours/day; null falls back to
   *  DEFAULT_PLANNED_HOURS, matching the approve RPC. */
  hours: number | null
  guardsCount: number
  idofEntryId: string | null
  reviewStatus: string
  /** Tenant / JRF (20260925100000) — both optional, NEVER flagged when
   *  absent (decision 1). Carried here so the closeout notice and the
   *  evidence PDF can both read them off this one query. */
  tenantName: string | null
  jrfSignedOn: string | null
}

export type CloseoutComparisonResult = {
  report: CloseoutReport
  guardName: string | null
  plannedDays: string[]
  comparison: CloseoutComparison
  isReduction: boolean
}

/** Inclusive day-by-day expansion of [start, end], noon-UTC anchored so the
 *  calendar day is stable regardless of host timezone (invariant #5). */
function expandDateRange(start: string, end: string): string[] {
  const days: string[] = []
  let cursor = start
  // Guard against a malformed/inverted range looping forever.
  let guardIterations = 0
  while (cursor <= end && guardIterations < 3660) {
    days.push(cursor)
    cursor = addDaysPHT(cursor, 1)
    guardIterations += 1
  }
  return days
}

export async function getCloseoutComparison(reportId: string): Promise<CloseoutComparisonResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: reportRow, error } = await admin
    .from('augmentation_reports')
    .select(
      'id, detachment_id, augmenting_guard_id, report_date, end_date, report_kind, shift, hours, guards_count, idof_entry_id, review_status, ' +
      'tenant_name, jrf_signed_on, ' +
      'detachment:detachments!detachment_id(name), ' +
      'augmenting_guard:employees!augmenting_guard_id(full_name)',
    )
    .eq('id', reportId)
    .single()

  if (error || !reportRow) {
    throw new Error(`getCloseoutComparison: report ${reportId} not found`)
  }

  const endDate: string = reportRow.end_date ?? reportRow.report_date
  const report: CloseoutReport = {
    id: reportRow.id,
    detachmentId: reportRow.detachment_id,
    detachmentName: reportRow.detachment?.name ?? null,
    augmentingGuardId: reportRow.augmenting_guard_id,
    reportDate: reportRow.report_date,
    endDate,
    reportKind: reportRow.report_kind,
    shift: reportRow.shift,
    hours: reportRow.hours != null ? Number(reportRow.hours) : null,
    guardsCount: reportRow.guards_count,
    idofEntryId: reportRow.idof_entry_id,
    reviewStatus: reportRow.review_status,
    tenantName: reportRow.tenant_name ?? null,
    jrfSignedOn: reportRow.jrf_signed_on ?? null,
  }

  const plannedDays = expandDateRange(report.reportDate, report.endDate)
  const isReduction = report.reportKind === 'temporary_reduction' || !report.augmentingGuardId

  if (isReduction) {
    // Reductions plan an ABSENCE, not a presence — no DTR "matched days" concept.
    return {
      report,
      guardName: null,
      plannedDays,
      comparison: compareCloseout(plannedDays, [], report.shift, DEFAULT_PLANNED_HOURS),
      isReduction: true,
    }
  }

  // shift + hours_rendered are read (not filtered) here — compareCloseout
  // needs to see a wrong-shift or still-open (hours_rendered NULL) row to
  // correctly classify it as MISSED rather than have it silently absent.
  const { data: dtrRows, error: dtrErr } = await admin
    .from('dtr_entries')
    .select('work_date, shift, hours_rendered')
    .eq('guard_id', report.augmentingGuardId as string)
    .eq('detachment_id', report.detachmentId)
    .gte('work_date', report.reportDate)
    .lte('work_date', report.endDate)
    .eq('status', 'present')

  if (dtrErr) {
    throw new Error(`getCloseoutComparison: dtr_entries read failed — ${dtrErr.message}`)
  }

  const presentRows: DtrPresentRow[] = (
    (dtrRows ?? []) as { work_date: string; shift: string | null; hours_rendered: number | string | null }[]
  ).map((r) => ({
    workDate: r.work_date,
    shift: r.shift,
    hoursRendered: r.hours_rendered != null ? Number(r.hours_rendered) : null,
  }))

  const plannedHours = report.hours ?? DEFAULT_PLANNED_HOURS

  return {
    report,
    guardName: reportRow.augmenting_guard?.full_name ?? null,
    plannedDays,
    comparison: compareCloseout(plannedDays, presentRows, report.shift, plannedHours),
    isReduction: false,
  }
}
