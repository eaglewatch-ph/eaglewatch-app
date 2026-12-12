'use server'

// Admin "File renewal" from the employee-profile 201 card. Thin wrapper:
// authorization (admin-only, keyed to the CALLING page's section per
// CLAUDE.md — human-resources, NOT the supervisor portal's key) + rate limit
// + notify. All submit invariants live in the shared core
// lib/doc201/renewal-submit.ts (same as the supervisor + guard surfaces).

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import { performRenewalSubmit, type RenewalSubmitInput } from '@/lib/doc201/renewal-submit'
import type { RenewalSubmitActionResult } from '@/lib/doc201/renewal-address'
import { loadAddressForUpload, type AddressLoadResult } from '@/lib/doc201/renewal-address-load'
import { UUID_RE } from '@/lib/doc201/copy-messages'

/** The address on file for the HR "File renewal" dialog (address documents only). Same gate as the submit action next to it. */
export async function loadProfileRenewalAddress(employeeId: string, docKey: string): Promise<AddressLoadResult> {
  const rbacGate = await requireAdminSectionEdit('human-resources', 'file 201 renewals')
  if (!rbacGate.ok) return { error: rbacGate.error }
  return loadAddressForUpload(createAdminClient(), employeeId, docKey, () => ({ ok: true }), 'loadProfileRenewalAddress: requireAdminSectionEdit(human-resources)')
}

export async function submitProfileDoc201Renewal(
  input: RenewalSubmitInput,
): Promise<RenewalSubmitActionResult> {
  // Admin-only surface: requireAdminSectionEdit = requireSectionEdit +
  // explicit isAdmin assert (CLAUDE.md authz rule, "admin-only surface" arm).
  const rbacGate = await requireAdminSectionEdit('human-resources', 'file 201 renewals')
  if (!rbacGate.ok) return { error: rbacGate.error }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const admin = createAdminClient()
  const res = await performRenewalSubmit(admin as never, input, {
    submittedBy: user.id,
    authorize: () => ({ ok: true }), // admin proven above — no detachment scoping
    // Hard-copy promise (R9-1): "guard will pass" = the guard promises, HR records it; "original collected by <supervisor>" = that supervisor
    // promises (HR is recorded_by). The core re-checks the supervisor is assigned / covering today (doc201_hard_copy_supervisor_ok).
    promiserFor: (kind, emp) => {
      if (kind === 'guard_will_pass') return { role: 'guard' as const, employeeId: emp.id }
      const sup = input.hardCopy?.kind === 'collected' ? input.hardCopy.supervisorUserId : undefined
      return typeof sup === 'string' && UUID_RE.test(sup) ? { role: 'supervisor' as const, userId: sup } : { error: 'Pick the supervisor who collected the original.' }
    },
  })
  if ('error' in res) return res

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
  // No revalidatePath: its only caller (RenewalSubmitDialog) router.refresh()es on success (one render per click).
  return { ok: true, submissionId: res.submissionId }
}
