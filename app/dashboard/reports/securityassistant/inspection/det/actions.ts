'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { safeExtension } from '@/lib/storage/safe-extension'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { isDuplicateClientSubmission, isDuplicateVisit } from '@/lib/supabase/idempotency'
import { findEmployeeIdForUserRead, requireUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import type { ReviewStatus } from '@/types/reports'
import { canOpenSoundoffInspection, ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { todayPHT } from '@/lib/datetime/pht'
import { prepareDetEdit, prepareDetSubmit, type DetExisting } from '@/lib/sa-inspections/det-actions'
import { MSG_FILING_CHECK_FAILED, MSG_CLIENT_ID_USED, MSG_VISIT_ALREADY_FILED, MSG_VISIT_EDIT_COLLIDES, visitDbErrorMessage } from '@/lib/sa-inspections/visit-fields'
import { mediaPath } from '@/lib/storage/media-ref'

const LIST_PATH = '/dashboard/reports/securityassistant/inspection/det'

function bool(fd: FormData, key: string): boolean { return fd.get(key) === 'on' }
function num(fd: FormData, key: string): number | null { const v = fd.get(key) as string; return v ? Number(v) : null }
function str(fd: FormData, key: string): string | null { const v = (fd.get(key) as string)?.trim(); return v || null }

async function uploadPhoto(supabase: Awaited<ReturnType<typeof createClient>>, userId: string, file: File): Promise<{ url: string | null; error: string | null }> {
  const path = `sa-inspections-det/${userId}/${Date.now()}.${safeExtension(file, 'jpg')}`
  const { error } = await supabase.storage.from('photos').upload(path, file, { contentType: file.type })
  if (error) return { url: null, error: error.message }
  return { url: mediaPath({ bucket: 'photos', key: path }), error: null }
}

// authz-ok: role-checked — `canOpenSoundoffInspection` (admin tier or SA) before the idempotency probe's result is used and before any insert;
// self-scoped filer, cross-site target is INTENTIONAL — sa_id /
// submitted_by are derived server-side from the caller's own user.id and are
// never client-supplied. detachment_id IS client-supplied and deliberately NOT
// scope-checked: replaying a getAccessibleDetachmentIds intersection against
// production showed it would reject 100% of sa_inspections_det (35/35) and 40%
// of sa_other_activities (264/663). Five ACTIVE SAs filed those inspections,
// each supervising 11-20 sites, with ZERO overlap between the sites they
// supervise and the sites they inspect; three candidate scope relations
// (detachment_supervisors, sa_store_assignments->store, same-client) all give
// zero matches. Roving cross-site inspection is the workflow, not abuse.
// Restricting it is an ops policy change — it needs a site picker limited to
// the SA's own sites plus an assignment backfill, not a silent server-side
// rejection on a field phone. Measured 2026-08-17; re-measure before revisiting.
export async function submitSAInspectionDet(
  _prevState: { error?: string },
  formData: FormData
): Promise<{ error?: string; code?: string; retryAfter?: number }> {
  const supabase = await createClient()
  // Local JWT verification (requireUser) instead of a supabase.auth.getUser()
  // network round-trip — a role-gated field submission, exactly the class
  // lib/auth.ts documents as safe for local verification (only account edits /
  // impersonation keep the full check).
  // No signed-in user: throw the signed-out Error, never redirect (Next would navigate the tab away and unmount the form, #2034).
  const user = await requireUser({ signedOut: 'throw' })

  const clientSubmissionId = (formData.get('client_submission_id') as string) || null

  // Employee lookup + idempotency probe (PWA PR3c) are independent reads —
  // one parallel round-trip instead of two sequential ones (SAs submit from
  // field phones; every serial ~40ms Supabase hop is felt). If we've already
  // filed this exact queued/replayed submission, return the original success
  // NOW so a replay is a free no-op.
  const [employeeLink, existing, { data: profile, error: profileError }] = await Promise.all([
    findEmployeeIdForUserRead(supabase, user.id),
    clientSubmissionId
      ? supabase
          .from('sa_inspections_det').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
          .then((r: { data: { id: string } | null }) => r.data)
      : Promise.resolve(null),
    supabase.from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[]; status: string }>(),
  ])
  // Owner decision 2026-10-06 (supervisor-inspection-writes): filing is for SAs
  // and the admin tier. Checked BEFORE the replay short-circuit so a refused
  // caller never gets a success redirect, and before any rate-limit spend or
  // insert. Keyed on canOpenSoundoffInspection, never on "is a supervisor": every
  // real SA also carries `supervisor`. A failed profile read is "could not
  // verify", not a refusal: it carries retryAfter, the only result the offline
  // replay handler retries, so a transient error never drops an SA's queued
  // submission. A missing profile row stays fail-closed.
  if (profileError) return { ...ROLE_CHECK_RETRY }
  if (!canOpenSoundoffInspection(activeRolesOf(profile))) return { error: 'Not allowed.' }
  if (existing) {
    revalidatePath(LIST_PATH)
    redirect(`${LIST_PATH}?flash=sa_insp_det_mcdo_submitted`)
  }
  // A failed employees read is "could not verify" (retryable), never "no employee linked": after the replay short-circuit, so a
  // submission that already landed stays a success (#2096).
  if (employeeLink.readFailed) return { ...ROLE_CHECK_RETRY }
  const saId = employeeLink.employeeId
  if (!saId) return { error: 'No employee record linked to your account. Ask an admin to link your account.' }
  const sa = { id: saId }

  // Typed visit span. A payload WITHOUT the hidden visit_fields_v marker (a stale page / an offline item queued before the deploy) is
  // stored undated, as posted. Versioned payloads are validated and, for a non-admin, the payroll period must be open: a failed
  // lookup is retryable (retryAfter), a locked period is permanent. Both refuse BEFORE the insert, and BEFORE the rate limit below:
  // the caller is already authenticated, role-checked and linked, and this is validation plus one indexed read, so a payroll-lookup
  // outage that retries every few minutes must not spend a token of the 75/hr bucket per retry (#2480).
  const visit = await prepareDetSubmit(supabase, sa.id, formData, { isAdmin: isAdminRole(activeRolesOf(profile)), today: todayPHT() })
  if ('error' in visit) return visit

  // Rate limit: 75/hr per SA. Same position in the flow as the guard-side
  // sound-off gate — AFTER the idempotency short-circuit above (so an offline
  // replay stays a free no-op even once the limit is hit) and BEFORE the photo
  // upload (so a rejected submit doesn't waste storage). This action is
  // registered as an offline replay handler in lib/offline/register-handlers.ts,
  // so a reconnecting phone can drain a queued burst in one go.
  const limit = await gate('inspection_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    // retryAfter: the offline replay handler keeps a queued submission only on a result carrying it (#2480).
    const refused = rateLimitError(limit, 'inspection_submit')
    return { error: refused.message, code: refused.error, retryAfter: refused.retryAfter }
  }

  const photoUrl: string | null = (formData.get('photo_url') as string)?.trim() || null

  const lat = formData.get('latitude') as string
  const lng = formData.get('longitude') as string

  const BOOL_FIELDS = [
    'cellphone_policy_ok','firearms_policy_ok','uniform_haircut_ok','biometrics_ok',
    'logbook_recording_ok','ddo_license_ok','guard_post_jd_ok','key_handling_ok',
    'frisking_policy_ok','guard_mounting_ok','forecast_schedule_ok','accessibility_form_ok',
    'manpower_tracker_ok','guard_list_ok','post_rotation_ok','shift_rotation_ok','mdbdo_ratio_ok',
    'vehicle_stat_report_ok','viber_text_formats_ok','client_reports_ok',
    'egts_chips_ok','motorcycle_standard_ok','agency_equipment_ok','client_equipment_ok',
    'guard_appraisal_done',
  ] as const

  const boolFields = Object.fromEntries(BOOL_FIELDS.map((f) => [f, bool(formData, f)]))

  const { error } = await supabase.from('sa_inspections_det').insert({
    sa_id:         sa.id,
    submitted_by:  user.id,
    client_submission_id: clientSubmissionId,
    detachment_id: str(formData, 'detachment_id'),
    travel_time_mins: num(formData, 'travel_time_mins'),
    ...visit.columns,
    security_hazards_notes: str(formData, 'security_hazards_notes'),
    total_violations: Number(formData.get('total_violations') || 0),
    remarks:       str(formData, 'remarks'),
    ...boolFields,
    photo_url:     photoUrl,
    latitude:      lat ? Number(lat) : null,
    longitude:     lng ? Number(lng) : null,
  } as never)

  if (error) {
    // A racing replay (same client_submission_id) hit the idempotency index → the
    // report already exists; treat as success. Any other 23505 is a real failure.
    // Success ONLY if the row holding this client id is this caller's own (the SELECT policy also admits linked accounts / supervisors /
    // admins, so a row merely visible to the caller is not proof THIS filing saved). An unreadable answer is retryable; no own row is a
    // permanent refusal (no retryAfter: the replay shows a failed item and keeps the draft).
    if (isDuplicateClientSubmission(error)) {
      if (!clientSubmissionId) return { error: MSG_CLIENT_ID_USED }
      const { data: own, error: ownReadError } = await supabase
        .from('sa_inspections_det').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
      if (ownReadError) return { error: MSG_FILING_CHECK_FAILED, retryAfter: 30 }
      if (own) {
        revalidatePath(LIST_PATH)
        redirect(`${LIST_PATH}?flash=sa_insp_det_mcdo_submitted`)
      }
      return { error: MSG_CLIENT_ID_USED }
    }
    // The visit index (#2327): this SA's live inspection of this site at these exact times already exists. Success ONLY if that row is
    // this submission (the index fired before the client_submission_id one in a race with itself); otherwise a refusal the SA must see.
    // The read inspects .error: an unreadable answer is retryable (a queued item that may already be saved must never become a
    // permanent failure), a zero-row answer is permanent with no retryAfter (the replay shows a failed item and keeps the draft).
    if (isDuplicateVisit(error)) {
      if (!clientSubmissionId) return { error: MSG_VISIT_ALREADY_FILED }
      const { data: mine, error: readError } = await supabase.from('sa_inspections_det').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
      if (readError) return { error: MSG_FILING_CHECK_FAILED, retryAfter: 30 }
      if (mine) {
        revalidatePath(LIST_PATH)
        redirect(`${LIST_PATH}?flash=sa_insp_det_mcdo_submitted`)
      }
      return { error: MSG_VISIT_ALREADY_FILED }
    }
    return { error: visitDbErrorMessage(error) ?? retiredRefMessage(error) ?? error.message }
  }
  redirect(`${LIST_PATH}?flash=sa_insp_det_mcdo_submitted`)
}

export async function reviewSAInspectionDet(
  id: string,
  _prevState: { error?: string; success?: boolean },
  formData: FormData
): Promise<{ error?: string; success?: boolean }> {
  // Admin tier AND write access to the section (classification-aware). The backing RLS policy is still literal 'admin' until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const rbacGate = await requireAdminSectionEdit('reports-sa', 'review inspections')
  if (!rbacGate.ok) return { error: rbacGate.error }
  const supabase = await createClient()

  const { error } = await supabase.from('sa_inspections_det').update({
    review_status:  formData.get('review_status') as ReviewStatus,
    reviewer_notes: (formData.get('reviewer_notes') as string)?.trim() || null,
  } as never).eq('id', id)

  if (error) return { error: error.message }
  revalidatePath(`/dashboard/reports/securityassistant/inspection/det/${id}`)
  return { success: true }
}

// Edit / delete are gated to admin OR the original submitter — same rule
// the SP-side inspection edit uses. Permission re-checked server-side so
// a non-admin SA can't bypass the UI.

const BOOL_FIELDS = [
  'cellphone_policy_ok','firearms_policy_ok','uniform_haircut_ok','biometrics_ok',
  'logbook_recording_ok','ddo_license_ok','guard_post_jd_ok','key_handling_ok',
  'frisking_policy_ok','guard_mounting_ok','forecast_schedule_ok','accessibility_form_ok',
  'manpower_tracker_ok','guard_list_ok','post_rotation_ok','shift_rotation_ok','mdbdo_ratio_ok',
  'vehicle_stat_report_ok','viber_text_formats_ok','client_reports_ok',
  'egts_chips_ok','motorcycle_standard_ok','agency_equipment_ok','client_equipment_ok',
  'guard_appraisal_done',
] as const

// authz-ok: role-checked — `canOpenSoundoffInspection` (admin tier or SA), then `isAdmin || existing.submitted_by === user.id`, before the update.
export async function updateSAInspectionDet(
  id: string,
  _prevState: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean; retryAfter?: number }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  const { data: existing } = await supabase
    .from('sa_inspections_det').select('submitted_by, sa_id, photo_url, submitted_at, visit_date, end_date, time_in, time_out').eq('id', id).is('deleted_at', null).single()
  if (!existing) return { error: 'Record not found.' }

  const { data: profile, error: profileError } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[]; status: string }>()
  // Owner decision 2026-10-06 (supervisor-inspection-writes): a supervisor who is
  // not also an SA may not edit, not even a row they filed. Keyed on
  // canOpenSoundoffInspection, never on "is a supervisor": every real SA also
  // carries `supervisor`. A failed profile read is "could not verify" (retryAfter),
  // never a permission denial; a missing row stays fail-closed.
  if (profileError) return { ...ROLE_CHECK_RETRY }
  if (!canOpenSoundoffInspection(activeRolesOf(profile))) {
    return { error: 'You do not have permission to edit this inspection.' }
  }
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(activeRolesOf(profile))
  if (!isAdmin && (existing as { submitted_by: string }).submitted_by !== user.id) {
    return { error: 'You do not have permission to edit this inspection.' }
  }

  // Owner edit rules (same as SP, applied to EVERY non-admin edit): within 7 days and only while the payroll period holding the report is
  // open; a dated row's date/times are admin-only. Checked BEFORE any photo upload or write. The DB guard enforces the same for direct writes.
  const visit = await prepareDetEdit(supabase, existing as unknown as DetExisting, formData, { isAdmin, today: todayPHT() })
  if ('error' in visit) return visit

  // Photo is optional on edit — keep the existing one unless a new file is sent.
  let photoUrl: string | null = (existing as { photo_url: string | null }).photo_url
  const file = formData.get('photo') as File | null
  if (file && file.size > 0) {
    const { url, error } = await uploadPhoto(supabase, user.id, file)
    if (error) return { error: `Photo upload failed: ${error}` }
    photoUrl = url
  }

  const boolFields = Object.fromEntries(BOOL_FIELDS.map((f) => [f, bool(formData, f)]))

  const { data: updatedRows, error } = await supabase.from('sa_inspections_det').update({
    detachment_id:          str(formData, 'detachment_id'),
    travel_time_mins:       num(formData, 'travel_time_mins'),
    ...visit.columns,
    security_hazards_notes: str(formData, 'security_hazards_notes'),
    total_violations:       num(formData, 'total_violations') ?? 0,
    remarks:                str(formData, 'remarks'),
    photo_url:              photoUrl,
    ...boolFields,
  } as never).eq('id', id).select('id')

  // An edit onto a live visit of the same SA, site, date and times (the owner or an admin changed them): the visit index, before the
  // generic copy (visitDbErrorMessage ignores 23505).
  if (error && isDuplicateVisit(error)) return { error: MSG_VISIT_EDIT_COLLIDES }
  if (error) return { error: visitDbErrorMessage(error) ?? retiredRefMessage(error) ?? error.message }
  // RLS (or a concurrent delete) can make the UPDATE match 0 rows without an error — never report that as saved.
  if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
    return { error: 'Nothing was saved — this inspection may have been deleted or you no longer have access. Reload and try again.' }
  }
  revalidatePath(`/dashboard/reports/securityassistant/inspection/det/${id}`)
  return { success: true }
}

