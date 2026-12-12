'use server'

// app/dashboard/reports/admin/sa-payroll/export-actions.ts
//
// On-demand CSV export for the SA Payroll Approval queue. Fetched when the user
// clicks "Download CSV" rather than shipped in the page payload on every render.
// A server action is its own POST endpoint with a stable id, so it re-checks
// authorization itself — the page's role gate covers the page render and nothing
// else (CLAUDE.md hard rule).

import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { parseSort } from '@/lib/queue-page/sort'
import { parseSaPayrollFilter } from '@/lib/sa-payroll/queue'
import { loadAllForExport } from './queue-loader'
import type { SaPayrollRow } from './queue-config'
import { assertSectionView } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { annotateQueueRows } from '@/lib/sa-payroll/queue-annotations'
import { unannotatedSignals } from '@/lib/sa-payroll/queue-signals'
import { loadProvisionalTotals, provisionalFor } from './provisional-totals'
import { parseOpenDutyFilter } from '@/lib/sa-payroll/open-duty-filter'
import { loadOpenDutyView, toOpenDutyCsvRows } from './open-duties/open-duty-view'
import type { OpenDutyCsvRow } from './open-duties/open-duties-csv'
import { parseComplianceParams } from '@/lib/sa-payroll/compliance-view'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import { loadLastRefusals, loadLastReminders } from '@/lib/sa-payroll/backlog-context'
import { loadTwinIdsByWindow } from '@/lib/sa-payroll/compliance-inputs'
import { loadComplianceView, toComplianceCsvRows } from './compliance/compliance-load'
import type { ComplianceCsvRow } from './compliance/compliance-csv'

// Same rule the page admits (owner decision 2026-10-01): an admin who can VIEW reports-admin. assertSectionView
// alone passes every non-admin through (it only narrows admins), and these exports carry every SA's payroll data —
// so the role check is explicit. A same-file helper, so lint:authz follows the gate transitively. Throws on denial.
async function assertSaPayrollAdminView() {
  const access = await assertSectionView('reports-admin')
  if (!access.isAdmin) throw new Error('Forbidden: Only admins can export SA payroll.')
  return access
}

export async function exportSaPayrollRows(
  searchParams: Record<string, string | undefined>,
): Promise<SaPayrollRow[]> {
  await assertSaPayrollAdminView()
  const supabase = await createClient()

  const rows = await loadAllForExport({
    supabase,
    filter: parseSaPayrollFilter(searchParams),
    sort: parseSort(searchParams.sort),
    today: todayPHT(),
  })
  // Same shared helpers the page uses, so the download can never describe a
  // different set than the table. Service role only AFTER the gate above (the
  // strict ledger reads every source; audit_log is super-admin-only under RLS).
  // Cost: one strict ledger pass over the PENDING rows in the filter (a short list)
  // plus one provisional pass over the DRAFT rows. Both start now and overlap.
  // Draft totals are computed here too: the stored bucket columns are only written
  // at Submit, so without this every draft would export as "not computed".
  // The loader's default pair cap applies (the export has no page-size ceiling);
  // a draft whose pair is dropped keeps provisional null and exports "not computed".
  // Server action = single-shot, so Date.now() is the request instant (getRequestNow
  // is only the same value, memoised for page renders).
  const annotationsP = annotateQueueRows(hasAdminClient() ? createAdminClient() : null, supabase, rows)
  const provisionalP = loadProvisionalTotals(supabase, rows, { nowMs: Date.now() })
  const [annotations, { byPairKey }] = await Promise.all([annotationsP, provisionalP])
  return rows.map((r) => ({
    ...r,
    provisional: provisionalFor(byPairKey, r),
    ...(annotations.get(r.id) ?? unannotatedSignals(r.queue_status, r.submitted_at)),
  }))
}

/**
 * The Open duties CSV. Calls the SAME loadOpenDutyView the page calls (same filter parse, same scan), so a download can
 * never describe a different set than the screen. A server action is its own POST endpoint: it re-gates itself.
 */
export async function exportOpenDutyRows(
  searchParams: Record<string, string | undefined>,
): Promise<OpenDutyCsvRow[]> {
  await assertSaPayrollAdminView()
  const supabase = await createClient()
  // Server action = single-shot, so Date.now() is the request instant (see exportSaPayrollRows).
  const nowMs = Date.now()
  // Service role only AFTER the gate; the waiting-requests read runs beside the view (a failed one is the column's 'unknown', never an error and never blank).
  const admin = hasAdminClient() ? createAdminClient() : null
  const [view, pending] = await Promise.all([
    loadOpenDutyView(supabase, { filter: parseOpenDutyFilter(searchParams), today: todayPHT(), nowMs }),
    admin ? loadPendingRequests(admin) : Promise.resolve({ ok: false as const }),
  ])
  // Anything but a fully-read, in-scope view is an ERROR, never an empty or partial file (a failed read is unknown, not zero).
  if (view.status === 'inputs_unavailable') throw new Error("Couldn't load payroll data right now — try again in a moment.")
  if (view.status === 'period_not_scanned') throw new Error("That period is older than the 24 finished periods this report covers (or hasn't started) — nothing to export.")
  if (view.status !== 'ok') return []   // no_roster / no_periods: the reads SUCCEEDED and there is genuinely nothing
  if (!view.backlog.available) throw new Error("Couldn't read sound-offs right now — try again in a moment.")
  return toOpenDutyCsvRows(view, nowMs, pending)
}

/**
 * The Compliance CSV: every cell of the SA rows the matrix shows for the same window/gaps/open params (all displayed
 * periods, all statuses; pre-data cells as `pre-data`). Runs the SAME loadComplianceView as the page, so a download can
 * never describe a different set than the screen. A server action is its own POST endpoint: it re-gates itself.
 */
export async function exportComplianceRows(
  searchParams: Record<string, string | undefined>,
): Promise<ComplianceCsvRow[]> {
  await assertSaPayrollAdminView()
  // Service role only AFTER the gate (audit_log and other users' notifications are not readable with the session client).
  const admin = hasAdminClient() ? createAdminClient() : null
  const supabase = await createClient()
  const today = todayPHT()
  // Server action = single-shot, so Date.now() is the request instant (see exportSaPayrollRows).
  const nowMs = Date.now()
  const load = await loadComplianceView(supabase, { params: parseComplianceParams(searchParams), today, nowMs })
  // Anything but a fully-read view is an ERROR, never an empty or partial file (a failed read is unknown, not zero).
  if (load.status === 'inputs_unavailable') throw new Error("Couldn't load payroll data right now — try again in a moment.")
  if (load.status !== 'ok') return []   // no_roster / no_periods: the reads SUCCEEDED and there is genuinely nothing
  if (!load.backlog.available) throw new Error("Couldn't read sound-offs right now — try again in a moment.")
  // A failed refusal / reminder read is NOT an error: those cells say "unknown" (refusalsKnown / remindersKnown); the rest of the file is right.
  const windowStarts = [...new Set(load.view.rows.flatMap((r) => r.cells.map((c) => c.period.start_date)))]
  const [refusals, reminders, twinIdsByWindow, pending] = await Promise.all([
    loadLastRefusals(admin, load.inputs.dmcRows),
    loadLastReminders(admin, load.inputs.roster.map((r) => r.id)),
    loadTwinIdsByWindow(supabase, windowStarts),
    // Like the refusal / reminder reads: a failed (or impossible) read is the column's 'unknown', never an error and never 0.
    admin ? loadPendingRequests(admin) : Promise.resolve({ ok: false as const }),
  ])
  return toComplianceCsvRows(load, { refusals, reminders, twinIdsByWindow, pending, today })
}
