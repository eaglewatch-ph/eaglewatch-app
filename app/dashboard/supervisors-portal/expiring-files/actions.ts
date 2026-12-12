'use server'

// Renewal-submission writes from the supervisors portal. Supervisors submit
// EVIDENCE into a queue — they never write employee_document_records
// themselves (spec non-goal). Scope is re-verified server-side: the target
// guard's detachment must be in the caller's detachment_supervisors scope
// (admins bypass). The role-agnostic core (validation, LESC resolution,
// one-pending, marker+stub+rollback, audit) lives in
// lib/doc201/renewal-submit.ts — shared with the guard self-service surface.

import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAccessibleDetachmentScope } from '@/lib/dtr-scope'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { logAuditEvent } from '@/lib/audit-log'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import { performRenewalSubmit, performRenewalWithdraw, type RenewalSubmitInput } from '@/lib/doc201/renewal-submit'
import type { RenewalSubmitActionResult } from '@/lib/doc201/renewal-address'
import { loadAddressForUpload, type AddressLoadResult } from '@/lib/doc201/renewal-address-load'
import { isSelfSubmittedBy } from '@/lib/doc201/renewal'
import { notifyGuardRenewalDecided } from '@/lib/doc201/renewal-notify'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'


// scopeReadFailed: the scope read errored, so allowedDetachmentIds is [] because nothing was read, not because the caller has no
// detachments: a refusal for lack of scope is then "could not verify" (retryable), never a permanent "not in your scope" (#2888).
type Caller = { userId: string; email: string | null; isAdmin: boolean; allowedDetachmentIds: string[] | null; scopeReadFailed: boolean }

/** supervisor-or-admin gate + detachment scope (null = admin, unrestricted). */
async function requireRenewalCaller(): Promise<{ ok: true; caller: Caller } | { ok: false; error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const { data: profile, error: profileErr } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  // A failed read is "could not verify" (retryable), never the permanent refusal below; PGRST116 is .single()'s no-row answer, a real refusal (#2937).
  if (profileErr && profileErr.code !== 'PGRST116') return { ok: false, error: ROLE_CHECK_RETRY.error }
  const roles = activeRolesOf(profile)
  const isAdmin = isAdminRole(roles)
  if (!isAdmin && !roles.includes('supervisor')) return { ok: false, error: 'Not authorised' }
  const scope = await getAccessibleDetachmentScope(supabase, user.id, isAdmin)
  return { ok: true, caller: { userId: user.id, email: user.email ?? null, isAdmin, allowedDetachmentIds: scope.ids, scopeReadFailed: scope.readFailed } }
}

export type SubmitRenewalInput = RenewalSubmitInput

/** The address on file for the supervisor upload dialogs (Expiring files and the LESP tab): the SAME gate and detachment scope as submitDoc201Renewal.
 *  Address documents only; any other key returns null without reading. */
export async function loadRenewalAddress(employeeId: string, docKey: string): Promise<AddressLoadResult> {
  const auth = await requireRenewalCaller()
  if (!auth.ok) return { error: auth.error }
  const { caller } = auth
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { error: rbacGate.error }
  const limit = await gate('default_server_action', `user:${caller.userId}`, { userId: caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  // A supervisor's scope is judged by the database in the SAME statement that reads the address (supervisorUserId); an admin is unscoped.
  const res = await loadAddressForUpload(createAdminClient(), employeeId, docKey, () => ({ ok: true }),
    'loadRenewalAddress: requireRenewalCaller + requireSectionEdit(reports-supervisor) + detachment scope', caller.isAdmin ? undefined : caller.userId)
  if ('ok' in res && res.data?.address) await auditAddressViewed(caller, employeeId, docKey)
  return res
}

/** One trail entry per supervisor read that actually returned a full address (#2899): who looked at which guard, never the address.
 *  Shared by the load and by the submit's freshAddress answer (a snapshot mismatch returns the address on file too). An admin writes none.
 *  The actor is the verified session caller, so the entry never depends on a second getUser(). Best-effort: logAuditEvent never throws,
 *  and the awaited read waits for the insert. */
async function auditAddressViewed(caller: Caller, employeeId: string, docKey: string): Promise<void> {
  if (caller.isAdmin) return
  await logAuditEvent({
    action: 'doc201_renewal.address_viewed', resourceType: 'employees', resourceId: employeeId,
    actor: { id: caller.userId, email: caller.email, role: 'supervisor' },
    metadata: { employeeId, docKey },
  }).catch(() => {})
}

export async function submitDoc201Renewal(
  input: SubmitRenewalInput,
): Promise<RenewalSubmitActionResult> {
  const auth = await requireRenewalCaller()
  if (!auth.ok) return { error: auth.error }
  const { caller } = auth

  // RBAC v2: requireRenewalCaller proves supervisor-or-admin; requireSectionEdit
  // narrows WHICH admin, keyed to this page's section (reports-supervisor).
  // Supervisors pass through requireSectionEdit untouched — admins only.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { error: rbacGate.error }

  const limit = await gate('default_server_action', `user:${caller.userId}`, { userId: caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const admin = createAdminClient()
  const res = await performRenewalSubmit(admin as never, input, {
    submittedBy: caller.userId,
    // A supervisor's detachment scope is judged by the core INSIDE the statement that reads the guard's row and address (supervisorUserId), on the
    // first read and again after a filing refusal; an admin is unscoped. Nothing is left to authorize.
    authorize: () => ({ ok: true }),
    supervisorUserId: caller.isAdmin ? undefined : caller.userId,
    // Hard-copy promise (plan R9-1, owner rev 5): who promises is decided HERE from the session, never by the client. "Guard will pass
    // the original" = the guard promises and the submitting supervisor records it; "original collected" = this supervisor promises (the
    // core checks they are assigned or covering). The submit gate above is unchanged.
    promiserFor: (kind, emp) => (kind === 'collected'
      ? { role: 'supervisor' as const, userId: caller.userId }
      : { role: 'guard' as const, employeeId: emp.id }),
  })
  if ('error' in res) {
    // A snapshot mismatch answers with the address on file (freshAddress): the same read as loadRenewalAddress, so the same entry.
    if (res.freshAddress?.address) await auditAddressViewed(caller, input.employeeId, input.docKey)
    return res
  }

  await notifyAdmins({
    allFailed: 'queue',
    type: 'doc201_renewal.submitted',
    priority: 'medium',
    detachmentId: res.employee.detachment_id ?? undefined,
    resourceType: 'doc201_renewal_submissions',
    resourceId: res.submissionId,
    title: `201 renewal submitted — ${res.employee.full_name}`,
    body: `${DOC201_GRID_SHORT_LABELS[input.docKey]} renewal (new expiry ${input.proposedExpiry}) awaits verification on 201 Files Audit → Renewals.`,
    payload: { employeeId: input.employeeId, docKey: input.docKey },
  }).catch(() => {})
  // no revalidatePath — RenewalSubmitDialog router.refresh()es (one render per click).
  return { ok: true, submissionId: res.submissionId }
}

export async function withdrawDoc201Renewal(
  submissionId: string,
  reason?: string,
): Promise<{ ok: true } | { error: string; stale?: true }> {
  const auth = await requireRenewalCaller()
  if (!auth.ok) return { error: auth.error }
  const { caller } = auth

  // See submitDoc201Renewal for why this pairing and this section key.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { error: rbacGate.error }

  const limit = await gate('default_server_action', `user:${caller.userId}`, { userId: caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const trimmedReason = reason?.trim() || null
  const admin = createAdminClient()
  const res = await performRenewalWithdraw(admin as never, submissionId, (sub) => {
    // Submitter, an admin, or a supervisor currently scoped to the guard's detachment.
    if (!caller.isAdmin && sub.submitted_by !== caller.userId) {
      const allowed = caller.allowedDetachmentIds ?? []
      if (!sub.detachment_id) return { error: 'Not authorised.' }
      if (!allowed.includes(sub.detachment_id)) {
        if (caller.scopeReadFailed) return { error: ROLE_CHECK_RETRY.error }
        return { error: 'Not authorised.' }
      }
    }
    // Withdrawing a GUARD's own submission destroys their uploaded scan and
    // makes them re-photograph — never allowed silently. A reason is
    // required (parity with reject) and reaches the guard verbatim. Runs
    // inside `authorize` so it blocks BEFORE the destructive write.
    const subject = {
      userId: sub.employees?.user_id ?? null,
      linkedUserIds: sub.employees?.linked_user_ids ?? null,
    }
    if (isSelfSubmittedBy(sub.submitted_by, subject)
        && !isSelfSubmittedBy(caller.userId, subject)
        && !trimmedReason) {
      return { error: "A reason is required to withdraw the guard's own submission — the guard will read it." }
    }
    return { ok: true }
  }, { reason: trimmedReason })
  if ('error' in res) return res

  // A supervisor/admin pulling a GUARD-submitted row must never be silent —
  // tell the guard so they can resubmit (owner decision Q2-A). But NOT when
  // the withdrawer IS the subject employee themself — an admin/supervisor/SA
  // can also have their own My Documents page (decision 8) and withdraw
  // their own self-submission from this queue instead; they already know,
  // same as the guard-side withdraw action skipping self-notification.
  const subjectEmployee = {
    userId: res.sub.employees?.user_id ?? null,
    linkedUserIds: res.sub.employees?.linked_user_ids ?? null,
  }
  if (isSelfSubmittedBy(res.sub.submitted_by, subjectEmployee)
      && !isSelfSubmittedBy(caller.userId, subjectEmployee)) {
    await notifyGuardRenewalDecided(admin as never, {
      employeeId: res.sub.employee_id,
      docLabel: res.sub.document_types?.label ?? 'Document',
      outcome: 'withdrawn',
      reason: trimmedReason,
    }).catch(() => {})
  }
  // no revalidatePath — ExpiringFilesView router.refresh()es (one render per click).
  return { ok: true }
}
