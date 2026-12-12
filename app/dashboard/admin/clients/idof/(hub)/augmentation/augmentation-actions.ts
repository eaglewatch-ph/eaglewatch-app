'use server'

// app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-actions.ts
//
// Admin server actions for the augmentation-report approval workflow
// (PR5b Task 5b-12). Approve/unapprove materialize (or unwind) a temporary
// idof_entries ledger row via the RPCs from 20260717170100_augmentation_rpcs.sql
// — this file never writes idof_entries directly. Reject is a plain status
// flip (no ledger row is ever created for a pending report).
//
// Every ledger-affecting action re-snapshots supervisor allowance standards
// around the write (snapshotStandards / notifyAfterIDOFWrite — see
// lib/allowance/tier-crossing-orchestrator.ts) so a headcount change that
// crosses an allowance tier notifies admins, exactly like the IDOF actions
// at app/dashboard/admin/clients/detachments/[id]/idofs/actions.ts.

import { revalidatePath } from 'next/cache'
import { requireSectionEdit, requireSectionView, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { requireSupervisorOrAdmin, assertDetachmentAccess } from '@/lib/auth'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { createAdminClient } from '@/lib/supabase/admin'
import { snapshotStandards, notifyAfterIDOFWrite } from '@/lib/allowance/tier-crossing-orchestrator'
import { notifyReviewedAfterWrite, notifyCloseoutAfterWrite } from '@/lib/augmentation/notify'
import { getCloseoutComparison, type CloseoutComparisonResult } from '@/lib/augmentation/closeout-data'
import { validateTenantName, validateJrfSignedOn } from '@/lib/augmentation/tenant-jrf'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'

const REPORTS_PATH = '/dashboard/admin/clients/idof/augmentation'
const SUPERVISOR_REPORTS_PATH = '/dashboard/supervisors-portal/daily-reports'
// approve / reject / unapprove / setAugmentationTenantJrf / closeout do NOT
// revalidatePath: every caller (the queue shell's optimistic runner,
// AugmentationQueueClient, AugmentationExpandedPanel, TenantJrfEditControl,
// CloseoutPanel) router.refresh()es on success, and a revalidatePath here would
// render the route a second time per click (CLAUDE.md, revalidatePath trap).
// setAugmentationEndDate keeps its revalidate: its supervisor caller
// (EndEarlyControl) does not refresh.

type ActionResult = { ok: true } | { error: string }

async function fetchDetachmentName(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  detachmentId: string,
): Promise<string | null> {
  const { data } = await admin
    .from('detachments')
    .select('name')
    .eq('id', detachmentId)
    .maybeSingle()
  return (data as { name: string } | null)?.name ?? null
}

/**
 * Approve a pending augmentation/temporary-reduction report: materializes a
 * temporary idof_entries ledger row via approve_augmentation_report, then
 * notifies on any allowance tier crossing and the filing supervisor.
 */
export async function approveAugmentation(reportId: string): Promise<ActionResult> {
  // augmentation_reports UPDATE RLS is admin-only; this is an admin approval
  // decision (not the filer's own end_date trim), so gate to admins explicitly
  // rather than relying on requireSectionEdit's supervisor bypass.
  const gate = await requireAdminSectionEdit('reports-admin', 'approve augmentation reports')
  if (!gate.ok) return { error: gate.error }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: reportRow, error: rErr } = await admin
    .from('augmentation_reports')
    .select('detachment_id, submitted_by')
    .eq('id', reportId)
    .single()
  const report = reportRow as { detachment_id: string; submitted_by: string } | null
  if (rErr || !report) return { error: 'Report not found' }

  const before = await snapshotStandards(admin, report.detachment_id)

  const { data: idofId, error } = await admin.rpc('approve_augmentation_report', {
    p_report_id: reportId,
    p_reviewer: gate.access.userId,
  })
  if (error) return { error: error.message }

  const detachmentName = await fetchDetachmentName(admin, report.detachment_id)
  await notifyAfterIDOFWrite(admin, report.detachment_id, before, { op: 'create', detachmentName })
  void notifyReviewedAfterWrite(admin, { reportId, filerUserId: report.submitted_by, approved: true })
  void logAuditEvent({
    action: AUDIT_ACTIONS.augmentation.approve,
    resourceType: 'augmentation_report',
    resourceId: reportId,
    metadata: { idof_entry_id: idofId ?? null },
  })

  return { ok: true }
}

/**
 * Reject a pending augmentation/temporary-reduction report. No ledger row
 * exists yet for a pending report, so this is a plain status update — use
 * unapproveAugmentation to reverse an already-approved report instead.
 */
export async function rejectAugmentation(reportId: string, reason: string): Promise<ActionResult> {
  // augmentation_reports UPDATE RLS is admin-only; reject is an admin decision.
  const gate = await requireAdminSectionEdit('reports-admin', 'reject augmentation reports')
  if (!gate.ok) return { error: gate.error }

  const trimmedReason = reason.trim()
  if (!trimmedReason) return { error: 'Reason required' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: reportRow, error: rErr } = await admin
    .from('augmentation_reports')
    .select('submitted_by')
    .eq('id', reportId)
    .single()
  const report = reportRow as { submitted_by: string } | null
  if (rErr || !report) return { error: 'Report not found' }

  const nowIso = new Date().toISOString()
  const { data: updated, error } = await admin
    .from('augmentation_reports')
    .update({
      review_status: 'rejected',
      reviewer_notes: trimmedReason,
      reviewer_id: gate.access.userId,
      reviewed_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', reportId)
    .eq('review_status', 'pending')
    .select('id')
  if (error) return { error: error.message }
  if (!updated || updated.length === 0) {
    return { error: 'Report is no longer pending — it may already have been reviewed.' }
  }

  void notifyReviewedAfterWrite(admin, {
    reportId,
    filerUserId: report.submitted_by,
    approved: false,
    reason: trimmedReason,
  })
  void logAuditEvent({
    action: AUDIT_ACTIONS.augmentation.reject,
    resourceType: 'augmentation_report',
    resourceId: reportId,
    metadata: { reason: trimmedReason },
  })

  return { ok: true }
}

/**
 * Reverse an approved-in-error report: deletes the linked idof_entries
 * ledger row and flips the report back to 'rejected' via
 * unapprove_augmentation_report, then notifies on the resulting allowance
 * tier crossing (headcount just dropped) and the filing supervisor.
 */
export async function unapproveAugmentation(reportId: string, reason: string): Promise<ActionResult> {
  // augmentation_reports UPDATE RLS is admin-only; unapprove is an admin decision.
  const gate = await requireAdminSectionEdit('reports-admin', 'un-approve augmentation reports')
  if (!gate.ok) return { error: gate.error }

  const trimmedReason = reason.trim()
  if (!trimmedReason) return { error: 'Reason required' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: reportRow, error: rErr } = await admin
    .from('augmentation_reports')
    .select('detachment_id, submitted_by')
    .eq('id', reportId)
    .single()
  const report = reportRow as { detachment_id: string; submitted_by: string } | null
  if (rErr || !report) return { error: 'Report not found' }

  const before = await snapshotStandards(admin, report.detachment_id)

  const { error } = await admin.rpc('unapprove_augmentation_report', {
    p_report_id: reportId,
    p_reviewer: gate.access.userId,
    p_reason: trimmedReason,
  })
  if (error) return { error: error.message }

  const detachmentName = await fetchDetachmentName(admin, report.detachment_id)
  await notifyAfterIDOFWrite(admin, report.detachment_id, before, { op: 'delete', detachmentName })
  void notifyReviewedAfterWrite(admin, {
    reportId,
    filerUserId: report.submitted_by,
    approved: false,
    reason: trimmedReason,
  })
  void logAuditEvent({
    action: AUDIT_ACTIONS.augmentation.unapprove,
    resourceType: 'augmentation_report',
    resourceId: reportId,
    metadata: { reason: trimmedReason },
  })

  return { ok: true }
}

/**
 * Trim or extend a report's end_date. Filer-or-admin path (matches the
 * report's own ownership rules) — set_augmentation_report_end_date already
 * syncs the linked ledger row's end_date when the report is approved, so no
 * allowance re-snapshot is needed here (the per-day headcount is unchanged,
 * only the date window shrinks/grows).
 */
export async function setAugmentationEndDate(reportId: string, endDate: string): Promise<ActionResult> {
  // requireSupervisorOrAdmin() proves the role — supervisors genuinely file
  // their own end-date trims here, so it stays. requireSectionEdit narrows the
  // ADMIN half: an admin restricted to read-only on reports-admin can still
  // view but not edit. Neither is sufficient alone.
  const access = await requireSupervisorOrAdmin()
  const gate = await requireSectionEdit('reports-admin')
  if (!gate.ok) return { error: gate.error }

  if (!endDate || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return { error: 'Invalid end date' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  // Ownership + scope. The RPC runs as the service role (auth.uid() is NULL
  // there), so the "whose report is this" check has to live HERE: without it
  // any supervisor could move the end date of ANY report — and with it the
  // linked idof_entries line — by posting a report id (Codex 2026-09-23 P1).
  // A supervisor may only move a report they filed, for a site they still
  // supervise; admins may move any. Same scope rule as the filing action
  // (supervisors-portal/daily-reports/actions.ts: assertDetachmentAccess).
  const { data: reportRow, error: rErr } = await admin
    .from('augmentation_reports')
    .select('detachment_id, submitted_by, review_status')
    .eq('id', reportId)
    .maybeSingle()
  const report = reportRow as
    | { detachment_id: string; submitted_by: string; review_status: string }
    | null
  if (rErr || !report) return { error: 'Report not found' }
  if (!access.isAdmin) {
    if (report.submitted_by !== access.userId) {
      return { error: 'You can only change the end date of a report you filed.' }
    }
    // A failed scope read leaves detachmentIds [] because nothing was read: "could not verify" (retryable), never "not assigned" (#2672).
    if (access.readFailed) return { ...ROLE_CHECK_RETRY }
    if (!(await assertDetachmentAccess(access, report.detachment_id))) {
      return { error: 'You are not assigned to this detachment.' }
    }
  }
  // A completed or rejected report is closed: moving its end date would
  // silently reopen (or re-date) a ledger window accounting already settled.
  // The RPC refuses too (20260924120000); this gives the friendly message.
  if (report.review_status !== 'pending' && report.review_status !== 'approved') {
    return { error: 'This report is already closed — its end date can no longer change.' }
  }

  const { error } = await admin.rpc('set_augmentation_report_end_date', {
    p_report_id: reportId,
    p_end_date: endDate,
    p_actor: access.userId,
  })
  if (error) return { error: error.message }

  void logAuditEvent({
    action: AUDIT_ACTIONS.augmentation.end_date,
    resourceType: 'augmentation_report',
    resourceId: reportId,
    metadata: { endDate },
  })

  revalidatePath(REPORTS_PATH)
  revalidatePath(SUPERVISOR_REPORTS_PATH)
  return { ok: true }
}

type TenantJrfResult = { ok: true; tenantName: string | null; jrfSignedOn: string | null } | { error: string }

/**
 * Add or correct a report's tenant / JRF-signed-date (20260925100000).
 * Admin-only, at ANY status — unlike setAugmentationEndDate this has no
 * supervisor path and no status guard: the JRF paperwork routinely arrives
 * after the report (even after the ledger window has closed), so a
 * pending/awaiting_closeout/completed/rejected report is all still editable
 * here. Runs through set_augmentation_report_tenant_jrf, which also syncs
 * the linked temp IDOF line's post_assignment when one exists.
 */
export async function setAugmentationTenantJrf(
  reportId: string,
  tenantName: string,
  jrfSignedOn: string,
): Promise<TenantJrfResult> {
  // Admin-only — decision 2: "Supervisors do not edit after filing." No dual
  // gate like setAugmentationEndDate's requireSupervisorOrAdmin — there is no
  // supervisor path to admit here.
  const gate = await requireAdminSectionEdit('reports-admin', 'edit augmentation tenant / JRF')
  if (!gate.ok) return { error: gate.error }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  // report_date ONLY — it bounds the JRF upper limit (see validateJrfSignedOn)
  // and is immutable post-filing (no action ever changes it), so reading it
  // ahead of the RPC's own row lock is safe. The tenant/JRF *before* values
  // do NOT come from this read (P3-1): under two concurrent admin edits this
  // read can be stale by the time the RPC below actually takes the lock and
  // writes, so the audit "before" comes from the RPC's own return instead.
  const { data: reportRow, error: rErr } = await admin
    .from('augmentation_reports')
    .select('report_date')
    .eq('id', reportId)
    .maybeSingle()
  const report = reportRow as { report_date: string } | null
  if (rErr || !report) return { error: 'Report not found' }

  // Mirrors the DB CHECKs (augmentation_reports_tenant_name_check /
  // _jrf_signed_on_check) so a bad value gets a friendly message instead of
  // a raw Postgres error.
  const tenantResult = validateTenantName(tenantName)
  if (!tenantResult.ok) return { error: tenantResult.error }
  const jrfResult = validateJrfSignedOn(jrfSignedOn, report.report_date)
  if (!jrfResult.ok) return { error: jrfResult.error }

  const { data: rpcRows, error } = await admin.rpc('set_augmentation_report_tenant_jrf', {
    p_report_id: reportId,
    p_tenant_name: tenantResult.value,
    p_jrf_signed_on: jrfResult.value,
    p_actor: gate.access.userId,
  })
  if (error) return { error: error.message }

  // RETURNS TABLE(...) comes back as a one-row array via PostgREST/supabase-js.
  const prior = (Array.isArray(rpcRows) ? rpcRows[0] : rpcRows) as
    | {
        prev_tenant_name: string | null
        prev_jrf_signed_on: string | null
        idof_entry_id: string | null
        synced_line: boolean
      }
    | undefined

  void logAuditEvent({
    action: AUDIT_ACTIONS.augmentation.tenant_jrf,
    resourceType: 'augmentation_report',
    resourceId: reportId,
    metadata: {
      before: { tenantName: prior?.prev_tenant_name ?? null, jrfSignedOn: prior?.prev_jrf_signed_on ?? null },
      after: { tenantName: tenantResult.value, jrfSignedOn: jrfResult.value },
      // idofEntryId is included whenever the report has one, even when the
      // temp line wasn't the one synced; postAssignmentAfter only when the
      // RPC actually resynced a linked TEMPORARY line (P2-2).
      idofEntryId: prior?.idof_entry_id ?? null,
      ...(prior?.synced_line ? { postAssignmentAfter: tenantResult.value ?? 'General' } : {}),
    },
  })

  return { ok: true, tenantName: tenantResult.value, jrfSignedOn: jrfResult.value }
}

/**
 * Bulk approve — sequential per-id (each approveAugmentation call is its own
 * transaction via the RPC), collecting per-row results so the caller's
 * BulkActionBar can surface partial failures instead of an all-or-nothing error.
 */
export async function bulkApproveAugmentation(
  { ids }: { ids: string[] },
): Promise<{ results: { id: string; ok: boolean; error?: string }[] }> {
  const results: { id: string; ok: boolean; error?: string }[] = []
  for (const id of ids) {
    const res = await approveAugmentation(id)
    if ('error' in res) {
      results.push({ id, ok: false, error: res.error })
    } else {
      results.push({ id, ok: true })
    }
  }
  return { results }
}

/**
 * Thin server-action wrapper around getCloseoutComparison (lib/augmentation/closeout-data.ts,
 * server-only) — CloseoutPanel.tsx is a client component and cannot import a
 * server-only reader directly, so it calls this action to load the
 * planned-vs-DTR comparison on expand. Returns plain, JSON-serializable data
 * only (no functions cross the client boundary).
 */
export async function getCloseoutComparisonAction(
  reportId: string,
): Promise<{ data: CloseoutComparisonResult } | { error: string }> {
  // Admin-only READ. requireSectionEdit alone passed every non-admin straight
  // through (it only narrows admins by classification), and the reader uses
  // the service role — so any signed-in guard could load any report's guard
  // names and DTR days. The role gate says "admin"; the view axis says which.
  const gate = await requireSectionView('reports-admin')
  if (!gate.ok) return { error: gate.error }
  if (!gate.access.isAdmin) return { error: 'Forbidden: admin role required' }

  try {
    const data = await getCloseoutComparison(reportId)
    return { data }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Failed to load closeout comparison' }
  }
}

/**
 * Complete ("close out") an approved report: optionally trims/extends
 * end_date via complete_augmentation_report (RPC also syncs the linked
 * idof_entries ledger row's end_date when finalEndDate differs), marks the
 * report completed, then fires the accounting closeout notice (which also
 * stamps idof_entries.accounting_informed_at, first-stamp-wins).
 *
 * Reductions (no augmenting guard) and exact-match augmentations both call
 * this with no finalEndDate — a plain confirm. A mismatched augmentation
 * passes the admin's chosen finalEndDate to trim/extend the range.
 */
export async function closeoutAugmentation(
  reportId: string,
  finalEndDate?: string,
  opts: { acknowledgeZeroMatch?: boolean } = {},
): Promise<ActionResult> {
  // augmentation_reports UPDATE RLS is admin-only; closeout is an admin decision.
  const gate = await requireAdminSectionEdit('reports-admin', 'close out augmentation reports')
  if (!gate.ok) return { error: gate.error }

  if (finalEndDate && !/^\d{4}-\d{2}-\d{2}$/.test(finalEndDate)) {
    return { error: 'Invalid end date' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: reportRow, error: rErr } = await admin
    .from('augmentation_reports')
    .select('detachment_id, idof_entry_id, submitted_by, review_status')
    .eq('id', reportId)
    .single()
  const report = reportRow as
    | { detachment_id: string; idof_entry_id: string | null; submitted_by: string; review_status: string }
    | null
  if (rErr || !report) return { error: 'Report not found' }
  if (report.review_status !== 'approved' || !report.idof_entry_id) {
    return { error: 'Only an approved report with a ledger entry can be closed out.' }
  }

  let comparison: CloseoutComparisonResult
  try {
    comparison = await getCloseoutComparison(reportId)
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Failed to compute closeout comparison' }
  }
  const matchedDays = comparison.isReduction ? 0 : comparison.comparison.matchedCount
  const plannedDays = comparison.isReduction ? 0 : comparison.comparison.plannedCount

  // Zero evidence is a real decision, not a default. Completing it tells
  // accounting "Verified 0/N planned days — update billing" and stamps the
  // ledger line's accounting_informed_at, so it must be either an actual
  // end-date change or an explicit acknowledgement. CloseoutPanel enforces the
  // same rule in the UI; this is the floor for a direct POST of the action.
  const changesEndDate = !!finalEndDate && finalEndDate !== comparison.report.endDate
  if (!comparison.isReduction && matchedDays === 0 && !changesEndDate && !opts.acknowledgeZeroMatch) {
    return {
      error: 'No planned day has matching DTR evidence. Pick a different final end date, or confirm you want to close it out anyway.',
    }
  }

  const { error } = await admin.rpc('complete_augmentation_report', {
    p_report_id: reportId,
    p_actor: gate.access.userId,
    p_final_end_date: finalEndDate ?? null,
  })
  if (error) return { error: error.message }

  const detachmentName = await fetchDetachmentName(admin, report.detachment_id)
  void notifyCloseoutAfterWrite(admin, {
    idofId: report.idof_entry_id,
    reportId,
    detachmentId: report.detachment_id,
    detachmentName: detachmentName ?? 'Unknown site',
    matchedDays,
    plannedDays,
    tenantName: comparison.report.tenantName,
    jrfSignedOn: comparison.report.jrfSignedOn,
  })
  void logAuditEvent({
    action: AUDIT_ACTIONS.augmentation.closeout,
    resourceType: 'augmentation_report',
    resourceId: reportId,
    metadata: { finalEndDate: finalEndDate ?? null, matchedDays, plannedDays },
  })

  return { ok: true }
}
