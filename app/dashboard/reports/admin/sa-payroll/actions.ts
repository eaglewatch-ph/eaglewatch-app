'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import {
  OWN_DMC_ERROR, STALE_DMC_ERROR, APPROVE_RACE_ERROR, UNSUBMITTED_DMC_ERROR,
  isOwnDmc, casOnReadState,
} from '@/lib/sa-payroll/review-authority'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import { requireDecider } from '@/lib/sa-payroll/decider-gate'
import { verifyBeforeApprove, gateApproval, type VerifiedLedger } from '@/lib/sa-payroll/approval-check'
import { gateDayReviews } from '@/lib/sa-payroll/day-review-gate'

const LIST_PATH = '/dashboard/reports/admin/sa-payroll'
const SA_PATH = '/dashboard/reports/securityassistant/payroll'

// authz-ok: gated by requireDecider (lib/sa-payroll/decider-gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-DMC; the approve branch then needs the verified inputs AND every day ticked by this approver (gateApproval + gateDayReviews); the write is a compare-and-set via the service-role writer it returns.
export async function reviewSAPayroll(
  payrollDmcId: string,
  decision: 'approved' | 'denied',
  reviewerNotes?: string,
): Promise<{ error?: string }> {
  const decider = await requireDecider(payrollDmcId)
  if (decider.error !== null) return { error: decider.error }
  // A never-submitted draft has no computed hours — nothing to approve or deny.
  // (Sending it back stays allowed.)
  if (!decider.dmc.submitted_at) return { error: UNSUBMITTED_DMC_ERROR }

  // Approve only on inputs proven unchanged since Submit (spec PR 1).
  let approvedFingerprint: string | null = null
  let approvedRev: number | null = null
  if (decision === 'approved') {
    const ledgers = new Map<string, VerifiedLedger>()
    const gated = await gateApproval(await verifyBeforeApprove(decider.writer, [payrollDmcId], ledgers), payrollDmcId, 'detail')
    if (!gated.ok) return { error: gated.message }
    // Every day ticked by THIS approver and still current (spec section 4); reuses the strict ledger verified just above.
    const days = await gateDayReviews(decider.writer, { dmcId: payrollDmcId, approverUserId: decider.userId, ledger: ledgers.get(payrollDmcId), source: 'detail' })
    if (!days.ok) return { error: days.message }
    approvedFingerprint = gated.fingerprint
    approvedRev = days.rev          // the rev the ticks were read at; the UPDATE below must still see exactly this
  }

  let q = casOnReadState(
    decider.writer
      .from('sa_payroll_dmcs')
      .update({
        review_status:  decision,
        reviewer_id:    decider.userId,
        reviewed_at:    new Date().toISOString(),
        reviewer_notes: reviewerNotes ?? null,
        approved_fingerprint: approvedFingerprint,
      })
      .eq('id', payrollDmcId),
    decider.dmc,
  )
  // ABA guard: a withdraw + re-submit between the check and this write must have
  // re-submitted the SAME inputs, or nothing is approved.
  if (approvedFingerprint) q = q.eq('source_fingerprint', approvedFingerprint)
  // Serialises with tick/untick (spec 2.1a): any tick or untick since the day check bumped day_review_rev under the DMC row lock, so this matches 0 rows.
  if (approvedRev !== null) q = q.eq('day_review_rev', approvedRev)
  const { data: done, error: updErr } = await q.select('id')

  if (updErr) return { error: 'Could not save the decision — try again.' }
  if (!done || done.length === 0) return { error: approvedRev !== null ? APPROVE_RACE_ERROR : STALE_DMC_ERROR }
  revalidatePath(LIST_PATH)
  revalidatePath(`${LIST_PATH}/${payrollDmcId}`)
  return {}
}

// authz-ok: gated by requireDecider (lib/sa-payroll/decider-gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-DMC; the write is a compare-and-set via the service-role writer it returns.
export async function sendBackSAPayroll(
  payrollDmcId: string,
  reviewerNotes?: string,
): Promise<{ error?: string }> {
  const decider = await requireDecider(payrollDmcId)
  if (decider.error !== null) return { error: decider.error }

  const { data: done, error: updErr } = await casOnReadState(
    decider.writer
      .from('sa_payroll_dmcs')
      .update({
        review_status:  'pending',
        reviewer_id:    decider.userId,
        reviewed_at:    new Date().toISOString(),
        reviewer_notes: reviewerNotes ?? null,
        submitted_at:   null,
        // Back to draft: reset the submit-computed totals too (NOT NULL DEFAULT 0
        // columns, so 0 is the blank-draft value) — they would otherwise stay stale
        // until resubmit and feed the queue's has-hours lens.
        total_mcdo_hours:      0,
        total_operation_hours: 0,
        total_admin_hours:     0,
        approved_fingerprint:  null,
      })
      .eq('id', payrollDmcId),
    decider.dmc,
  ).select('id')

  if (updErr) return { error: 'Could not send this back — try again.' }
  if (!done || done.length === 0) return { error: STALE_DMC_ERROR }
  revalidatePath(LIST_PATH)
  revalidatePath(`${LIST_PATH}/${payrollDmcId}`)
  revalidatePath(SA_PATH)
  return {}
}

export async function deleteSAPayroll(
  payrollDmcId: string,
): Promise<{ error?: string }> {
  // Admin + reports-admin edit, same helper and rule as the decisions
  // (PR S; owner decision 2026-10-01). The supervisor role is no elevation.
  // Deleting is the most destructive path here (no undo), so the classification
  // axis must hold too — a classification-denied admin cannot remove a DMC.
  const gate = await requireAdminSectionEdit('reports-admin', 'delete a DMC.')
  if (!gate.ok) return { error: gate.error }
  const user = { id: gate.access.userId }
  const supabase = await createClient()

  // An admin never removes their own payroll record either (fail closed).
  if (!hasAdminClient()) return { error: 'Deleting is unavailable right now — try again later.' }
  const [own, { data: dmc, error: readErr }] = await Promise.all([
    loadOwnEmployeeIds(createAdminClient(), user.id),
    (supabase as any).from('sa_payroll_dmcs').select('sa_id').eq('id', payrollDmcId).maybeSingle(),
  ])
  if (!own.ok) return { error: OWN_LOOKUP_ERROR }
  if (readErr) return { error: 'Could not load this DMC — try again.' }
  if (!dmc) return { error: 'DMC not found.' }
  if (isOwnDmc(own.ids, dmc.sa_id)) return { error: OWN_DMC_ERROR }

  const { error: delErr } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .delete()
    .eq('id', payrollDmcId)

  if (delErr) return { error: 'Could not delete this DMC — try again.' }
  revalidatePath(LIST_PATH)
  revalidatePath(SA_PATH)
  redirect(LIST_PATH)
}
