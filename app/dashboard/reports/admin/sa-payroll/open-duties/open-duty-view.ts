// app/dashboard/reports/admin/sa-payroll/open-duties/open-duty-view.ts
//
// The Open duties view model: resolve the requested period FIRST (independently of any window), load the shared
// compliance inputs for the window that period needs, scan, build the backlog, then filter. Used by the page AND the
// export (Task 7), so the banner, the counts, the table and the CSV all describe ONE scan.
//
// Never a silently unfiltered list, never a false "No open duties": a failed read is `inputs_unavailable`, an
// unknown period id is reported (`notice`) and dropped, an unscannable period says so before any scan runs.

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { resolveRequestedPeriod } from '@/lib/sa-payroll/open-duty-period'
import { scopeForWindow, filterBacklogRows, type OpenDutyFilter } from '@/lib/sa-payroll/open-duty-filter'
import { loadComplianceInputs, type ComplianceInputs } from '@/lib/sa-payroll/compliance-inputs'
import { candidateCells, buildBacklog, type Backlog, type BacklogRow } from '@/lib/sa-payroll/open-duty-backlog'
import { scanOpenDuties } from '@/lib/sa-payroll/open-duty-scan'
import { reminderReach } from '@/lib/sa-payroll/reminder-reach'
import { partnerHintText } from '@/lib/sa-payroll/open-duty-shared'
import { pendingBySoundoff, type PendingRequest } from '@/lib/sa-payroll/corrections/request-state'
import { phtDateOf } from '@/lib/datetime/pht'
import type { OpenDutyCsvRow } from './open-duties-csv'

export type OpenDutyViewRow = BacklogRow & {
  saName: string
  reminderCovered: boolean
  reminderGap: null | 'current_period' | 'older_than_reach'
}

export type OpenDutyView =
  | { status: 'inputs_unavailable'; failed: string[] }                       // a roster/period/deadline/DMC/first-sound-off/requested-period read failed
  | { status: 'no_roster' }                                                 // genuinely empty (the reads succeeded)
  | { status: 'no_periods' }
  | { status: 'period_not_scanned'; notice: 'period_too_old' | 'period_not_started' }
  | {
      status: 'ok'
      inputs: ComplianceInputs
      backlog: Backlog
      rows: OpenDutyViewRow[]
      effectiveWindow: 6 | 12 | 24
      notice: 'unknown_period' | null
      /** The CANONICAL id of the requested period (a noncanonical twin id in the URL resolves to this), for the Period select. */
      canonicalPeriodId: string | null
      /** SAs with at least one on-screen row a reminder covers. */
      remindableSaIds: string[]
    }

export async function loadOpenDutyView(
  supabase: SupabaseClient,
  a: { filter: OpenDutyFilter; today: string; nowMs: number },
): Promise<OpenDutyView> {
  const { filter, today, nowMs } = a
  const periodsRes = await readSaPeriods(supabase)
  if (!periodsRes.ok) return { status: 'inputs_unavailable', failed: ['periods'] }
  const allPeriods = periodsRes.periods

  let effectiveWindow: 6 | 12 | 24 = filter.window
  let periodWindow: { start: string; end: string } | null = null
  let canonicalPeriodId: string | null = null
  let notice: 'unknown_period' | null = null
  if (filter.periodId) {
    const requested = await resolveRequestedPeriod(supabase, filter.periodId, allPeriods)
    if (requested.status === 'unavailable') return { status: 'inputs_unavailable', failed: ['requested_period'] }
    if (requested.status === 'unknown') {
      notice = 'unknown_period'                        // the period filter is dropped, visibly
    } else {
      const scope = scopeForWindow(requested.period, allPeriods, today, filter.window)
      if (scope.kind === 'too_old') return { status: 'period_not_scanned', notice: 'period_too_old' }
      if (scope.kind === 'not_started') return { status: 'period_not_scanned', notice: 'period_not_started' }
      effectiveWindow = scope.windowSize
      periodWindow = scope.window
      canonicalPeriodId = requested.period.id
    }
  }

  const res = await loadComplianceInputs(supabase, { windowSize: effectiveWindow, today, includeCurrent: true, allPeriods })
  if (!res.ok) {
    if (res.reason === 'unavailable') return { status: 'inputs_unavailable', failed: res.failed }
    return res.reason === 'no_roster' ? { status: 'no_roster' } : { status: 'no_periods' }
  }
  const inputs = res.inputs

  const candidates = candidateCells(inputs.cells)
  const scan = await scanOpenDuties(
    supabase,
    candidates.map((c) => ({ saId: c.saId, periodStart: c.period.start_date, periodEnd: c.period.end_date })),
    { nowMs },
  )
  const backlog = buildBacklog({ candidates, scan })

  const reach = reminderReach(inputs.cells, allPeriods, today)
  const nameById = new Map(inputs.roster.map((r) => [r.id, r.full_name]))
  const currentStart = inputs.currentPeriod?.start_date ?? null
  // The filter is applied AFTER the scan, so the banner, counts and CSV all describe one scan.
  const rows: OpenDutyViewRow[] = filterBacklogRows(backlog.rows, { saId: filter.saId, kind: filter.kind, periodWindow }).map((row) => {
    const covered = row.periods.some((p) => reach(row.saId).has(p.periodStart))
    return {
      ...row,
      saName: nameById.get(row.saId) ?? 'Security Assistant',
      reminderCovered: covered,
      reminderGap: covered ? null : row.periods.every((p) => p.periodStart === currentStart) ? 'current_period' : 'older_than_reach',
    }
  })
  // Remindable = at least one ON-SCREEN row a reminder covers (a period filter can hide the covered rows).
  const remindableSaIds = [...new Set(rows.filter((r) => r.reminderCovered).map((r) => r.saId))]

  return { status: 'ok', inputs, backlog, rows, effectiveWindow, notice, canonicalPeriodId, remindableSaIds }
}

/** The CSV rows for an OK view: the SAME rows the table shows (view.rows), as plain strings/numbers. On-duty-now is not in
 *  view.rows, so it is never exported. Age is measured at `nowMs` (the request instant the view was loaded at). */
export function toOpenDutyCsvRows(
  view: Extract<OpenDutyView, { status: 'ok' }>,
  nowMs: number,
  /** loadPendingRequests: ok:false = unknown (the column says 'unknown', never blank) */
  pending: { ok: true; items: PendingRequest[] } | { ok: false },
): OpenDutyCsvRow[] {
  const waiting = pending.ok ? pendingBySoundoff(pending.items) : null
  return view.rows.map((r) => ({
    saName: r.saName,
    periods: r.periods.map((p) => p.periodCode).join('; '),
    kind: r.kind,
    at: r.at,
    workDate: r.workDate,
    ageHours: Math.round((Math.max(0, nowMs - Date.parse(r.at)) / 3_600_000) * 10) / 10,
    periodStatus: r.periods.map((p) => p.status).join('; '),
    soundoffPath: `/dashboard/reports/securityassistant/soundoff/${r.soundoffId}`,
    likelyPartner: partnerHintText(r) ?? '',
    fixRequested: !waiting ? 'unknown' : waiting[r.soundoffId] ? phtDateOf(waiting[r.soundoffId].requestedAt) : '',
  }))
}
