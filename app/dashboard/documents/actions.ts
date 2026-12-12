'use server'

// Self-service 201 renewal actions, for whoever is logged in. Every action
// resolves the CALLER's own employee row (user_id OR linked_user_ids —
// findEmployeeIdForUser) and only ever operates on that row: submit for
// self, withdraw own submission, sign scan URLs for own record / own
// submission. Any role with a linked employee row may use these (spec
// decision 8) — role gating is deliberately absent; self-scoping IS the
// authorization. Writes delegate to the shared core in
// lib/doc201/renewal-submit.ts; the submissions land in the same admin queue
// as supervisor submissions (no supervisor gate — owner decision 1).

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { findEmployeeIdForUserRead } from '@/lib/auth'
import { EMPLOYEE_LINK_UNVERIFIED } from '@/lib/auth/employee-link'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { DOC201_DOC_KEYS, DOC201_GRID_SHORT_LABELS, DOC201_LESC_KEY, type Doc201GridKey } from '@/lib/doc201/expiry'
import { performRenewalSubmit, performRenewalWithdraw, type RenewalSubmitInput } from '@/lib/doc201/renewal-submit'
import type { RenewalSubmitActionResult } from '@/lib/doc201/renewal-address'
import { loadAddressForUpload, type AddressLoadResult } from '@/lib/doc201/renewal-address-load'

const BUCKET = 'employee-documents'

type OwnCaller = { userId: string; employeeId: string }

/** Authenticated + linked to an employee row. No role filter (self-scoped). */
async function requireOwnEmployee(): Promise<{ ok: true; caller: OwnCaller } | { ok: false; error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const link = await findEmployeeIdForUserRead(supabase, user.id)
  // A failed read is "could not verify" (retry), never "not linked" (#2096).
  if (link.readFailed) return { ok: false, error: EMPLOYEE_LINK_UNVERIFIED }
  const employeeId = link.employeeId
  if (!employeeId) return { ok: false, error: 'Your account is not linked to an employee record.' }
  return { ok: true, caller: { userId: user.id, employeeId } }
}

// authz-ok: self-scoped — rejects when input.employeeId !== caller.employeeId,
// and the authorize callback passed into performRenewalSubmit re-checks the
// same equality server-side.
export async function submitMyDoc201Renewal(
  input: RenewalSubmitInput,
): Promise<RenewalSubmitActionResult> {
  const auth = await requireOwnEmployee()
  if (!auth.ok) return { error: auth.error }
  const { caller } = auth
  const limit = await gate('default_server_action', `user:${caller.userId}`, { userId: caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  // Self-scope is THE gate: whatever the client sent, the target must be the
  // caller's own employee row. Fail fast here (before the DB round-trip
  // below); the `authorize` callback passed to performRenewalSubmit is the
  // REAL gate — it re-checks against the server-loaded employee row, not
  // client input, so the two can never disagree in practice.
  if (input.employeeId !== caller.employeeId) return { error: 'You can only submit renewals for your own documents.' }

  const admin = createAdminClient()
  const res = await performRenewalSubmit(admin as never, input, {
    submittedBy: caller.userId,
    authorize: (emp) => emp.id === caller.employeeId
      ? { ok: true }
      : { error: 'You can only submit renewals for your own documents.' },
    // "I'll bring the original by <date>": the promiser is the caller's own employee row (alias-aware lookup above). A guard cannot
    // record a supervisor's "original collected" mark.
    promiserFor: (kind) => (kind === 'guard_will_pass'
      ? { role: 'guard' as const, employeeId: caller.employeeId }
      : { error: 'Only a supervisor can mark an original as collected.' }),
  })
  if ('error' in res) return res

  // Distinct admin kind (the supervisor kind's registry copy says "a
  // supervisor submitted…") + supervisor FYI for the guard's detachment.
  await notifyAdmins({
    allFailed: 'queue',
    type: 'doc201_renewal.self_submitted',
    priority: 'medium',
    detachmentId: res.employee.detachment_id ?? undefined,
    resourceType: 'doc201_renewal_submissions',
    resourceId: res.submissionId,
    title: `201 renewal self-submitted — ${res.employee.full_name}`,
    body: `${DOC201_GRID_SHORT_LABELS[input.docKey]} renewal (new expiry ${input.proposedExpiry}) submitted by the guard themself. Review on 201 Files Audit → Renewals.`,
    payload: { employeeId: input.employeeId, docKey: input.docKey, selfSubmitted: true },
  }).catch(() => {})
  if (res.employee.detachment_id) {
    await notifySupervisors({
      allFailed: 'queue',
      type: 'doc201_renewal.guard_fyi', priority: 'low', detachmentId: res.employee.detachment_id,
      title: `${res.employee.full_name} self-submitted a 201 renewal`,
      body: `${DOC201_GRID_SHORT_LABELS[input.docKey]} (new expiry ${input.proposedExpiry}) — went straight to the admin queue. No action needed; if something looks wrong you can withdraw it from Pending verification (a reason is required and the guard is notified).`,
      payload: { submissionId: res.submissionId, employeeId: input.employeeId, docKey: input.docKey },
    }).catch(() => {})
  }
  // no revalidatePath — RenewalSubmitDialog router.refresh()es (one render per click).
  return { ok: true, submissionId: res.submissionId }
}

// authz-ok: self-scoped — the target must be the caller's own employee row (requireOwnEmployee); another employee's id is refused before any read.
// The guard sees their own address on file in the upload dialog (address documents only; any other key returns null without reading).
export async function loadMyRenewalAddress(employeeId: string, docKey: string): Promise<AddressLoadResult> {
  const auth = await requireOwnEmployee()
  if (!auth.ok) return { error: auth.error }
  const { caller } = auth
  const limit = await gate('default_server_action', `user:${caller.userId}`, { userId: caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (employeeId !== caller.employeeId) return { error: 'You can only submit renewals for your own documents.' }
  return loadAddressForUpload(createAdminClient(), caller.employeeId, docKey,
    (emp) => (emp.id === caller.employeeId ? { ok: true } : { error: 'You can only submit renewals for your own documents.' }),
    'loadMyRenewalAddress: requireOwnEmployee (own row)')
}

// authz-ok: self-scoped — the authorize callback checks
// sub.employee_id === caller.employeeId.
export async function withdrawMyDoc201Renewal(
  submissionId: string,
): Promise<{ ok: true } | { error: string; stale?: true }> {
  const auth = await requireOwnEmployee()
  if (!auth.ok) return { error: auth.error }
  const { caller } = auth
  const limit = await gate('default_server_action', `user:${caller.userId}`, { userId: caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const admin = createAdminClient()
  // Authorization = "the submission's employee is ME" — NOT submitted_by
  // equality, which breaks for multi-login guards (documented gotcha).
  const res = await performRenewalWithdraw(admin as never, submissionId, (sub) =>
    sub.employee_id === caller.employeeId ? { ok: true } : { error: 'Not authorised.' })
  if ('error' in res) return res
  // No self-notification: the guard withdrew it themself.
  // no revalidatePath — MyDocumentsList router.refresh()es (one render per click).
  return { ok: true }
}

/** Signed URL (1 h) for the scan ON RECORD for one of MY documents. */
// authz-ok: self-scoped — query filtered .eq('employee_id', auth.caller.employeeId).
export async function getMyRecordScanUrl(
  docKey: Doc201GridKey,
): Promise<{ ok: true; url: string } | { error: string }> {
  const auth = await requireOwnEmployee()
  if (!auth.ok) return { error: auth.error }
  const limit = await gate('default_server_action', `user:${auth.caller.userId}`, { userId: auth.caller.userId, resourceType: 'employee_document_records' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  const validKeys: readonly string[] = [...DOC201_DOC_KEYS, DOC201_LESC_KEY]
  if (!validKeys.includes(docKey)) return { error: 'Unknown document type.' }
  const admin = createAdminClient()
  const typeKey = docKey === DOC201_LESC_KEY ? 'security_license' : docKey
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: rec } = await (admin as any)
    .from('employee_document_records')
    .select('file_path, document_types!document_type_id!inner(key)')
    .eq('employee_id', auth.caller.employeeId)
    .eq('document_types.key', typeKey)
    .maybeSingle()
  if (!rec?.file_path) return { error: 'No scan on record for this document yet.' }
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(rec.file_path, 3600)
  if (error || !data) return { error: 'Could not open the scan. Please try again.' }
  return { ok: true, url: data.signedUrl }
}

/**
 * Signed URL (1 h) for the scan on one of MY OWN submissions, in any status.
 * Pending/rejected/approved all still have a live object at `file_path`
 * (approve COPIES the scan into the canonical record path rather than
 * moving it, so the submission's own copy survives) — a `withdrawn` scan
 * is queued for the 48h sweeper (performRenewalWithdraw keeps it until then)
 * and is called out with its own message below instead of the generic retry copy.
 */
// authz-ok: self-scoped — rejects unless sub.employee_id === auth.caller.employeeId.
export async function getMySubmissionScanUrl(
  submissionId: string,
): Promise<{ ok: true; url: string } | { error: string }> {
  const auth = await requireOwnEmployee()
  if (!auth.ok) return { error: auth.error }
  const limit = await gate('default_server_action', `user:${auth.caller.userId}`, { userId: auth.caller.userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: sub } = await (admin as any)
    .from('doc201_renewal_submissions')
    .select('employee_id, file_path, status')
    .eq('id', submissionId).maybeSingle()
  if (!sub || sub.employee_id !== auth.caller.employeeId) return { error: 'Submission not found.' }
  if (sub.status === 'withdrawn') return { error: 'This submission was withdrawn — its scan is no longer available.' }
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(sub.file_path, 3600)
  if (error || !data) return { error: 'Could not open the scan. Please try again.' }
  return { ok: true, url: data.signedUrl }
}
