'use server'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { sendTrainingInviteEmail } from '@/lib/training/invite-send'
import {
  BULK_INVITE_MAX_PER_CALL,
  isBulkInviteCohort,
  BULK_INVITE_COHORT_DEFAULT,
} from '@/lib/training/bulk-invite'
import { getBulkInviteCandidates, type BulkInviteCandidateResult } from '@/lib/training/bulk-invite-candidates'
import { logId } from '@/lib/uuid'

// Caller-supplied ids reach failure logs only when they are real uuids; anything else could be a pasted email or note.

export interface BulkInviteResultRow {
  employeeId: string
  email: string
  ok: boolean
  error?: string
}

export async function sendBulkTrainingInvites(
  targets: { employeeId: string; email: string; guardName: string }[],
): Promise<{ ok: true; results: BulkInviteResultRow[] } | { ok: false; error: string }> {
  // Enforced SERVER-side. The dialog also batches under this cap, but a client
  // cap is a hint, not a control — and this action is reachable by anyone who
  // can already edit the training section. Rejecting (rather than truncating)
  // is safe because the dialog loops: nobody is silently dropped.
  if (targets.length > BULK_INVITE_MAX_PER_CALL) {
    return { ok: false, error: `Send at most ${BULK_INVITE_MAX_PER_CALL} invites per call — the dialog batches automatically.` }
  }
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: g.error }
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required' }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in' }

  const r = await gate('training_bulk_invite', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'training_invite',
  })
  if (!r.allowed) return { ok: false, error: rateLimitError(r, 'training_bulk_invite').message }

  // Current on-file addresses, so a typed-in override gets persisted to the
  // profile after a successful send — same behavior as the single-invite
  // action (invite-actions.ts). Targets are capped at 50, so one .in() is fine.
  const admin = createAdminClient()
  const { data: currentRows } = await (admin as any)
    // pii-read: service-role — requireSectionEdit('training') + an explicit isAdmin check at the top of this action
    .from('employees')
    .select('id, email')
    .in('id', targets.map((t) => t.employeeId))
  const currentEmail = new Map<string, string>(
    (currentRows ?? []).map((r: any) => [r.id as string, ((r.email as string | null) ?? '').trim().toLowerCase()]),
  )

  const results: BulkInviteResultRow[] = []
  for (const t of targets) {
    try {
      const res = await sendTrainingInviteEmail({
        employeeId: t.employeeId,
        email: t.email,
        guardName: t.guardName,
        invitedBy: user.id,
      })
      results.push({
        employeeId: t.employeeId,
        email: t.email,
        ok: res.ok,
        error: res.ok ? undefined : res.error,
      })
      const sentTo = t.email.trim().toLowerCase()
      if (res.ok && sentTo !== currentEmail.get(t.employeeId)) {
        // As the operator (x-ew-actor): the employee edit history names them (#2746).
        await (createAdminClientAs(user.id) as any).from('employees').update({ email: sentTo }).eq('id', t.employeeId)
      }
    } catch (e) {
      console.error('[training] bulk invite send failed', { employeeId: logId(t.employeeId), name: e instanceof Error ? e.name : typeof e })
      results.push({
        employeeId: t.employeeId,
        email: t.email,
        ok: false,
        error: 'Could not send this invite. Please try again.',
      })
    }
  }
  return { ok: true, results }
}

/** Re-fetch the candidate list for a different cohort without a page reload.
 *  Same gate as the send action — this reads names + emails of un-provisioned
 *  employees, which is PII, so it is NOT open to any signed-in session. */
export async function fetchBulkInviteCandidates(
  cohort: string,
): Promise<{ ok: true; data: BulkInviteCandidateResult } | { ok: false; error: string }> {
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: g.error }
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required' }
  try {
    const data = await getBulkInviteCandidates(isBulkInviteCohort(cohort) ? cohort : BULK_INVITE_COHORT_DEFAULT)
    return { ok: true, data }
  } catch (error) {
    console.error('[training] the invite candidates did not load', { error })
    return { ok: false, error: 'Could not load the people to invite. Please try again.' }
  }
}
