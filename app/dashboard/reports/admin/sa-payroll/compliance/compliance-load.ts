// app/dashboard/reports/admin/sa-payroll/compliance/compliance-load.ts
//
// The Compliance load, shared by the page AND the CSV action so they can never diverge: inputs → candidates → scan
// (+ last sound-off) → backlog → buildComplianceView. Plus the CSV mapping over the view the screen renders.
//
// A failed read is UNKNOWN, never empty: `inputs_unavailable` for the inputs; the scan reports itself through
// `backlog.available` (the page shows "?" badges + a banner, the CSV action throws).

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadComplianceInputs, type ComplianceInputs } from '@/lib/sa-payroll/compliance-inputs'
import { candidateCells, buildBacklog, type Backlog } from '@/lib/sa-payroll/open-duty-backlog'
import { scanOpenDuties } from '@/lib/sa-payroll/open-duty-scan'
import { loadLastSoundoffDates, lastReminderByWindow, type loadLastRefusals, type loadLastReminders } from '@/lib/sa-payroll/backlog-context'
import { buildComplianceView, lastSoundoffDaysBySa, type ComplianceParams, type ComplianceView } from '@/lib/sa-payroll/compliance-view'
import { OWED_STATUSES, windowKey } from '@/lib/sa-payroll/obligations'
import { cellKeyOf } from '@/lib/sa-payroll/open-duty-shared'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { pendingForPeriod, type PendingRequest } from '@/lib/sa-payroll/corrections/request-state'
import type { ComplianceCsvRow } from './compliance-csv'

export type ComplianceLoad =
  | { status: 'inputs_unavailable' }
  | { status: 'no_roster' }
  | { status: 'no_periods' }
  | {
      status: 'ok'
      inputs: ComplianceInputs
      backlog: Backlog
      view: ComplianceView
      lastSoundoff: Awaited<ReturnType<typeof loadLastSoundoffDates>>
    }

export async function loadComplianceView(
  supabase: SupabaseClient,
  a: { params: ComplianceParams; today: string; nowMs: number },
): Promise<ComplianceLoad> {
  const { params, today, nowMs } = a
  // Only ELAPSED periods are displayed (an SA cannot be non-compliant for the period they are currently working);
  // the current period rides along in the inputs so the open-duty scan can report its blocking duties.
  const res = await loadComplianceInputs(supabase, { windowSize: params.windowSize, today, includeCurrent: true })
  if (!res.ok) {
    if (res.reason === 'unavailable') return { status: 'inputs_unavailable' }
    return { status: res.reason }
  }
  const { inputs } = res
  if (inputs.periods.length === 0) return { status: 'no_periods' }

  const saIds = inputs.roster.map((r) => r.id)
  const candidates = candidateCells(inputs.cells)
  const [scan, lastSoundoff] = await Promise.all([
    scanOpenDuties(
      supabase,
      candidates.map((c) => ({ saId: c.saId, periodStart: c.period.start_date, periodEnd: c.period.end_date })),
      { nowMs },
    ),
    loadLastSoundoffDates(supabase, saIds),
  ])
  const backlog = buildBacklog({ candidates, scan })
  const view = buildComplianceView({ inputs, backlog, params })
  return { status: 'ok', inputs, backlog, view, lastSoundoff }
}

/** Every cell of every SA row on screen (all displayed periods, all statuses; pre-data cells as `pre-data`), in the
 *  screen's worst-first order. `today` is the request's PHT date. */
export function toComplianceCsvRows(
  load: Extract<ComplianceLoad, { status: 'ok' }>,
  extra: {
    refusals: Awaited<ReturnType<typeof loadLastRefusals>>
    reminders: Awaited<ReturnType<typeof loadLastReminders>>
    /** loadTwinIdsByWindow: null = that read failed */
    twinIdsByWindow: Map<string, string[]> | null
    /** loadPendingRequests: ok:false = unknown (the column says 'unknown', never 0) */
    pending: { ok: true; items: PendingRequest[] } | { ok: false }
    today: string
  },
): ComplianceCsvRow[] {
  const { inputs, view, lastSoundoff } = load
  const { today } = extra
  const saIds = inputs.roster.map((r) => r.id)
  const nameById = new Map(inputs.roster.map((r) => [r.id, r.full_name]))
  const soundoffDays = lastSoundoffDaysBySa(saIds, lastSoundoff, today)

  const refusalsKnown = extra.refusals.ok
  const byRefusal = extra.refusals.ok ? extra.refusals.byWindow : null
  // Reminders match by either twin id: without the twin-id map the match is impossible, so that is "unknown" too.
  const remindersKnown = extra.reminders.ok && extra.twinIdsByWindow !== null
  const windows = view.rows.flatMap((r) => r.cells.map((c) => ({ saId: c.saId, start: c.period.start_date, end: c.period.end_date })))
  const byReminder = extra.reminders.ok && extra.twinIdsByWindow
    ? lastReminderByWindow(extra.reminders.rows, extra.twinIdsByWindow, windows)
    : null

  return view.rows.flatMap((row) => row.cells.map((c): ComplianceCsvRow => {
    const key = windowKey(c.saId, c.period.start_date, c.period.end_date)
    const owed = !c.preData && OWED_STATUSES.includes(c.status)
    const badge = owed ? view.badges[cellKeyOf(c.saId, c.period.start_date)] : undefined
    const refusal = byRefusal?.get(key)
    const days = soundoffDays[c.saId]
    return {
      saName: nameById.get(c.saId) ?? 'Security Assistant',
      period: c.period.period_code,
      periodStart: c.period.start_date,
      periodEnd: c.period.end_date,
      status: c.preData ? 'pre-data' : c.status,
      openDuties: !owed ? '' : badge?.state === 'ok' ? badge.openDutyCount : 'unknown',
      onDutyNow: badge?.state === 'ok' && badge.onDutyNow ? 'yes' : '',
      deadline: c.deadline ?? '',
      // diffDaysPHT(from, to) = to − from: (deadline, today) is POSITIVE for a past deadline. `overdue` already implies a deadline < today.
      daysOverdue: c.overdue && c.deadline ? diffDaysPHT(c.deadline, today) : '',
      lastRefusedSubmit: refusal?.at ?? '',
      refusedOpenCount: refusal?.openDutyCount ?? '',
      refusalsKnown,
      lastReminder: byReminder?.get(key) ?? '',
      remindersKnown,
      daysSinceLastSoundoff: days ?? '',
      correctionRequestsWaiting: extra.pending.ok
        ? pendingForPeriod(extra.pending.items, c.saId, c.period.start_date, c.period.end_date).length
        : 'unknown',
    }
  }))
}
