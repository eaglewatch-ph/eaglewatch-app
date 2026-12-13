'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { safeExtension } from '@/lib/storage/safe-extension'
import { extractPhotoPaths, PHOTOS_BUCKET } from '@/lib/storage/photo-paths'
import { createAdminClient } from '@/lib/supabase/admin'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { isDuplicateClientSubmission, isDuplicateVisit } from '@/lib/supabase/idempotency'
import { requireSaOrAdmin, requireUser } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { gateInspectionFiling, gateInspectionEdit } from '@/lib/reports/filing-gates'
import { recordFilingFromForm, inspectionRef } from '@/lib/ai-grammar/record-filing'
import { INSPECTION_NARRATIVE_FIELDS } from '@/lib/ai-grammar/config'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { readVisitFields, checkNewVisit, checkDmcOpenDetailed, checkEditVisit, visitDbErrorMessage, MSG_PERIOD_CHECK_FAILED, MSG_FILING_CHECK_FAILED, MSG_CLIENT_ID_USED, MSG_CLIENT_NOT_SET_UP, MSG_STORE_NOT_OURS_MCDO, spInspectionClient, storeClientDbErrorMessage, MSG_VISIT_ALREADY_FILED, MSG_VISIT_EDIT_COLLIDES } from '@/lib/sa-inspections/visit-fields'
import { DMC_RETRY_AFTER_SECS } from '@/lib/sa-inspections/det-actions'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const LIST_PATH = INSPECTION_LIST_PATH.mcdo

function bool(fd: FormData, key: string): boolean {
  return fd.get(key) === 'on'
}
function num(fd: FormData, key: string): number | null {
  const v = fd.get(key) as string
  return v ? Number(v) : null
}
function str(fd: FormData, key: string): string | null {
  const v = (fd.get(key) as string)?.trim()
  return v || null
}

function jsonArr(fd: FormData, key: string): unknown[] {
  const v = fd.get(key) as string | null
  if (!v) return []
  try {
    const parsed = JSON.parse(v)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function buildFields(formData: FormData) {
  return {
    store_id:                        str(formData, 'detachment_id'),
    guard_id:                        str(formData, 'guard_id'),
    guard_name:                      str(formData, 'guard_name'),
    place_of_origin:                 str(formData, 'place_of_origin'),
    travel_time_mins:                num(formData, 'travel_time_mins'),
    time_spent_mins:                 num(formData, 'time_spent_mins'),
    start_time:                      str(formData, 'start_time'),
    end_time:                        str(formData, 'end_time'),
    time_since_last_activity_mins:   num(formData, 'time_since_last_activity_mins'),
    bearing_rating:                  num(formData, 'bearing_rating'),
    uniform_appearance_rating:       num(formData, 'uniform_appearance_rating'),
    uniform_hygiene_deviations:      jsonArr(formData, 'uniform_hygiene_deviations'),
    alertness_rating:                num(formData, 'alertness_rating'),
    politeness_rating:               num(formData, 'politeness_rating'),
    cellphone_compliance_rating:     num(formData, 'cellphone_compliance_rating'),
    uir_rating:                      num(formData, 'uir_rating'),
    critical_incident_rating:        num(formData, 'critical_incident_rating'),
    attendance_rating:               num(formData, 'attendance_rating'),
    logbook_rating:                  num(formData, 'logbook_rating'),
    travel_path_signed:              bool(formData, 'travel_path_signed'),
    travel_paths_completed_count:    num(formData, 'travel_paths_completed_count'),
    health_declaration_required:     bool(formData, 'health_declaration_required'),
    health_declaration_done:         bool(formData, 'health_declaration_done'),
    opening_closing_required:        bool(formData, 'opening_closing_required'),
    opening_closing_checklist_done:  bool(formData, 'opening_closing_checklist_done'),
    lfo_compliant:                   bool(formData, 'lfo_compliant'),
    tickler_policy_compliant:        bool(formData, 'tickler_policy_compliant'),
    bag_inspection_compliant:        bool(formData, 'bag_inspection_compliant'),
    midnight_sales_violation:        bool(formData, 'midnight_sales_violation'),
    parking_overstaying:             bool(formData, 'parking_overstaying'),
    break_receipts_compliant:        bool(formData, 'break_receipts_compliant'),
    generator_set_ok:                bool(formData, 'generator_set_ok'),
    alarm_backdoor_ok:               bool(formData, 'alarm_backdoor_ok'),
    cctv_defective_count:            num(formData, 'cctv_defective_count'),
    dvr_defective_count:             num(formData, 'dvr_defective_count'),
    parking_monitored:               bool(formData, 'parking_monitored'),
    drive_thru_present:              bool(formData, 'drive_thru_present'),
    drive_thru_checked:              bool(formData, 'drive_thru_checked'),
    parking_slots_count:             num(formData, 'parking_slots_count'),
    rm_mic_on_duty:                  bool(formData, 'rm_mic_on_duty'),
    rm_mic_name:                     str(formData, 'rm_mic_name'),
    rm_mic_contact:                  str(formData, 'rm_mic_contact'),
    rm_mic_concerns:                 str(formData, 'rm_mic_concerns'),
    sa_recommendation:               str(formData, 'sa_recommendation'),
  }
}

const MSG_STORE_REQUIRED = 'Pick a store from the list.'

// The picker lists only this client's stores, but a server action is its own POST endpoint: a hand-built request could file another
// client's store. Same client resolution as the store trigger (20270102100100: the earliest row of that name); no such row fails closed with a
// configuration error (retryable only on submit, see there), a failed client or store read is retryable, never a silent pass. The two reads
// are independent: one hop.
type StoreRefusal = { error: string; retryAfter?: number }
async function storeRefusal(supabase: Awaited<ReturnType<typeof createClient>>, storeId: string): Promise<StoreRefusal | null> {
  const [clientRes, storeRes] = await Promise.all([
    spInspectionClient(supabase, 'McDonalds'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments').select('client_id, status').eq('id', storeId).maybeSingle(),
  ])
  if (clientRes.error || storeRes.error) return { error: MSG_FILING_CHECK_FAILED, MSG_CLIENT_ID_USED, retryAfter: 30 }
  const clientId = (clientRes.data as { id: string } | null)?.id
  if (!clientId) return { error: MSG_CLIENT_NOT_SET_UP }
  const store = storeRes.data as { client_id: string | null; status: string | null } | null
  // The new-inspection picker lists only single_post stores: an operational one is not selectable, whoever's it is.
  if (store?.status !== 'single_post' || store.client_id !== clientId) return { error: MSG_STORE_NOT_OURS_MCDO }
  return null
}

// This call's own new photo upload, referenced by nothing once the UPDATE is refused. The SA's own session has no delete policy on the
// photos bucket, hence the service-role client; a failed removal never changes the refusal (orphan cleanup remains).
async function removeUnreferencedUpload(uploadedUrl: string | null): Promise<void> {
  if (!uploadedUrl) return
  try {
    const { error: rmErr } = await createAdminClient().storage.from(PHOTOS_BUCKET).remove(extractPhotoPaths([uploadedUrl]))
    if (rmErr) console.error('[sa-inspection-sp] edit photo not removed after a refused edit')
  } catch { console.error('[sa-inspection-sp] edit photo not removed after a refused edit') }
}

async function uploadPhoto(supabase: Awaited<ReturnType<typeof createClient>>, userId: string, file: File): Promise<{ url: string | null; error: string | null }> {
  const path = `sa-inspections-sp/${userId}/${Date.now()}.${safeExtension(file, 'jpg')}`
  const { error } = await supabase.storage.from('photos').upload(path, file, { contentType: file.type })
  if (error) return { url: null, error: error.message }
  return { url: supabase.storage.from('photos').getPublicUrl(path).data.publicUrl, error: null }
}

export async function submitSAInspectionSP(
  _prevState: { error?: string },
  formData: FormData
): Promise<{ error?: string; retryAfter?: number }> {
  const supabase = await createClient()
  // Local JWT verification (requireUser) instead of a supabase.auth.getUser()
  // network round-trip — a role-gated field submission, exactly the class
  // lib/auth.ts documents as safe for local verification (only account edits /
  // impersonation keep the full check).
  // No signed-in user: throw the signed-out Error, never redirect (Next would navigate the tab away and unmount the form, #2034).
  const user = await requireUser({ signedOut: 'throw' })

  const clientSubmissionId = (formData.get('client_submission_id') as string) || null

  // Employee lookup + idempotency probe are independent reads — one parallel
  // round-trip instead of two sequential ones (SAs submit from field phones;
  // every serial ~40ms Supabase hop is felt). If we already have a row with
  // this queued/replayed submit's client-minted UUID, redirect to the success
  // URL immediately.
  const [g, existing] = await Promise.all([
    gateInspectionFiling('sa_inspections_sp'),
    clientSubmissionId
      ? supabase
          .from('sa_inspections_sp').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
          .then((r: { data: { id: string } | null; error?: unknown }) => ({ data: r.data, failed: Boolean(r.error) }))
      : Promise.resolve({ data: null, failed: false }),
  ])
  // Role refusal / unverifiable role come BEFORE the replay short-circuit and the
  // rate limit (owner decision 2026-10-06): a supervisor who is not also an SA
  // never gets a success redirect for a matching client_submission_id and never
  // burns quota. A failed profile read carries retryAfter, the only result the
  // offline replay handler retries (ROLE_CHECK_RETRY). The other eligibility
  // denials (employee link, section gate) keep their place below.
  if (!g.ok && g.reason === 'role') return { error: g.error }
  if (!g.ok && g.reason === 'unverified') return { error: g.error, retryAfter: g.retryAfter }
  // A failed probe never falls through to the store check: that could refuse a filing that is already saved (its store may have moved since).
  // Retryable, so a queued item that may be saved already is never failed for good.
  if (existing.failed) return { error: MSG_FILING_CHECK_FAILED, MSG_CLIENT_ID_USED, retryAfter: 30 }
  if (existing.data) {
    revalidatePath(LIST_PATH)
    redirect(`${LIST_PATH}?flash=sa_insp_sp_mcdo_submitted`)
  }

  // Rate limit: 75/hr per SA. Same placement and reasoning as the det twins —
  // after the idempotency short-circuit, before the photo upload. Offline
  // replay handler (lib/offline/register-handlers.ts), so bursts are expected.
  const limit = await gate('inspection_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    // retryAfter: the offline replay waits for the refill instead of failing the queued item for good.
    const refused = rateLimitError(limit, 'inspection_submit')
    return { error: refused.message, retryAfter: refused.retryAfter }
  }

  // Eligibility (employee link or super-admin, then the reports-sa section
  // gate) is gateInspectionFiling (lib/reports/filing-gates.ts — the old inline
  // checks moved there with the same messages; the one checkFilingGrammar
  // consults). It started above, concurrently with the probe, whose RESULT is
  // checked first so a replay wins over a gate denial (P2-8). The rate limit
  // above stays BEFORE the denial is returned, so denial order is unchanged:
  // replay -> rate limit -> eligibility. The ROLE denial is the exception: it is
  // returned before the replay (see above).
  if (!g.ok) return { error: g.error }
  const sa = { id: g.employeeId }

  // The posted store must belong to this form's client (a refusal stores nothing).
  // An empty store would file a NULL store_id, outside the visit index and this check (the form already requires one).
  const storeId = str(formData, 'detachment_id')
  if (!storeId) return { error: MSG_STORE_REQUIRED }
  const storeCheck = await storeRefusal(supabase, storeId)
  // A client row that is missing or renamed is fixed by an admin, not by a retry, yet it must not fail a queued offline item for good
  // (the replay retries only results with retryAfter): the SA's draft survives until the row is back.
  if (storeCheck) return storeCheck.error === MSG_CLIENT_NOT_SET_UP ? { ...storeCheck, retryAfter: 30 } : storeCheck

  // Typed visit span (SP visit dates). A payload WITHOUT the hidden visit_fields_v marker is a legacy row (an offline
  // item queued before the dates existed, or a stale cached page): no dates, today's submit-time payroll rule. The
  // marker only names the payload FORMAT; it grants nothing. Runs after the replay short-circuit, rate limit and
  // eligibility so an already-inserted replay still wins.
  const visit = readVisitFields(formData)
  const visitCheck = checkNewVisit(visit, { isAdmin: g.isAdmin, today: todayPHT() })
  if ('error' in visitCheck) return { error: visitCheck.error }
  if (visitCheck.dated && !g.isAdmin) {
    // Non-admin: the SA's DMC for the period holding the visit must be open (fail closed on any lookup error). A failed
    // lookup is retryable (the offline replay keeps the item); a locked period is permanent.
    const lock = await checkDmcOpenDetailed(supabase, sa.id, visit.visit_date as string)
    if (lock.kind === 'locked') return { error: lock.message }
    if (lock.kind === 'lookup_failed') return { error: MSG_PERIOD_CHECK_FAILED, retryAfter: DMC_RETRY_AFTER_SECS }
  }

  // The form uploads the photo eagerly (browser → Supabase Storage) and
  // passes the finished public URL via the hidden `photo_url` input.
  const photoUrl: string | null = (formData.get('photo_url') as string)?.trim() || null

  const lat = formData.get('latitude') as string
  const lng = formData.get('longitude') as string

  const insertRow = {
    sa_id:        sa.id ?? null,
    submitted_by: user.id,
    ...buildFields(formData),
    ...(visitCheck.dated ? { visit_date: visit.visit_date, end_date: visit.end_date } : {}),
    photo_url: photoUrl,
    latitude:  lat ? Number(lat) : null,
    longitude: lng ? Number(lng) : null,
    client_submission_id: clientSubmissionId,
  }

  // The new row's id is only needed to record a filing-time grammar check, so
  // RETURNING is requested only when the grammar token is present — requests
  // without it make the exact same single INSERT as before. (The submitter's
  // own SELECT policy admits the row: submitted_by = auth.uid().)
  const wantsId = Boolean(formData.get('__grammar_token'))
  const insertQuery = supabase.from('sa_inspections_sp').insert(insertRow as never)
  const { data: inserted, error } = wantsId
    ? await insertQuery.select('id').single()
    : await insertQuery

  if (error) {
    // Success ONLY if the row holding this client id is this caller's own (the SELECT policy also admits linked accounts / supervisors /
    // admins, so a row merely visible to the caller is not proof THIS filing saved). An unreadable answer is retryable; no own row is a
    // permanent refusal (no retryAfter: the replay shows a failed item and keeps the draft).
    if (isDuplicateClientSubmission(error)) {
      if (!clientSubmissionId) return { error: MSG_CLIENT_ID_USED }
      const { data: own, error: ownReadError } = await supabase
        .from('sa_inspections_sp').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
      if (ownReadError) return { error: MSG_FILING_CHECK_FAILED, MSG_CLIENT_ID_USED, retryAfter: 30 }
      if (own) {
        revalidatePath(LIST_PATH)
        redirect(`${LIST_PATH}?flash=sa_insp_sp_mcdo_submitted`)
      }
      return { error: MSG_CLIENT_ID_USED }
    }
    // The visit index (#2429): this SA's live inspection of this store at these exact times already exists. Success ONLY if that row is
    // this submission (the index fired before the client_submission_id one in a race with itself); otherwise a refusal the SA must see.
    // The read is scoped to the submitter (the SELECT policy also admits linked accounts / supervisors / admins, so a row merely visible
    // to the caller is not proof THIS filing saved) and inspects .error: an unreadable answer is retryable (a queued item that may
    // already be saved must never become a permanent failure); a zero-row answer is permanent with no retryAfter (the replay shows a
    // failed item and keeps the draft).
    if (isDuplicateVisit(error)) {
      if (!clientSubmissionId) return { error: MSG_VISIT_ALREADY_FILED }
      const { data: mine, error: readError } = await supabase
        .from('sa_inspections_sp').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
      if (readError) return { error: MSG_FILING_CHECK_FAILED, MSG_CLIENT_ID_USED, retryAfter: 30 }
      if (mine) {
        revalidatePath(LIST_PATH)
        redirect(`${LIST_PATH}?flash=sa_insp_sp_mcdo_submitted`)
      }
      return { error: MSG_VISIT_ALREADY_FILED }
    }
    // The trigger's not-set-up refusal (the client row vanished after the precheck) carries retryAfter like the precheck: the queued item waits for the row.
    const storeMsg = storeClientDbErrorMessage(error, MSG_STORE_NOT_OURS_MCDO)
    if (storeMsg === MSG_CLIENT_NOT_SET_UP) return { error: storeMsg, retryAfter: 30 }
    return { error: visitDbErrorMessage(error) ?? storeMsg ?? retiredRefMessage(error) ?? error.message }
  }

  // Filing-time AI grammar provenance (spec §17.5.3): a complete no-op when the
  // hidden grammar fields are absent (build never runs). Best-effort, never
  // throws, never changes the redirect. `saved` is read from the payload this
  // action just wrote (already trimmed by buildFields), never from the client.
  await recordFilingFromForm(formData, {
    kind: 'inspection', surface: 'inspection-mcdo-submit', actor: user.id,
    build: () => ({
      target: { reportRef: inspectionRef('sa_inspections_sp', (inserted as { id: string }).id) },
      saved: Object.fromEntries(INSPECTION_NARRATIVE_FIELDS.map((k) => [k, insertRow[k]])),
    }),
  })

  redirect(`${LIST_PATH}?flash=sa_insp_sp_mcdo_submitted`)
}

export async function updateSAInspectionSP(
  id: string,
  _prevState: { error?: string; success?: boolean },
  formData: FormData
): Promise<{ error?: string; success?: boolean; retryAfter?: number }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  // Existence/ownership/section gate is gateInspectionEdit (the old inline
  // checks, verbatim; it re-derives auth.getUser(), but this action still needs
  // `user` above for uploadPhoto and the recorder's actor). It returns the row
  // it read, so no second read is needed.
  const editGate = await gateInspectionEdit('sa_inspections_sp', id)
  if (!editGate.ok) return { error: editGate.error }
  const existing = editGate.row

  // The edit form re-posts the stored store, so the client check runs only when the store CHANGES (a store later moved to another
  // client must not block an unrelated edit). An edit never clears a stored store (a NULL store_id is outside the visit index), but a row
  // whose store was deleted (store_id already NULL) may re-post an empty one. Before any photo upload.
  const storeId = str(formData, 'detachment_id')
  if (!storeId && existing.store_id) return { error: MSG_STORE_REQUIRED }
  if (storeId && storeId !== existing.store_id) {
    const storeCheck = await storeRefusal(supabase, storeId)
    if (storeCheck) return storeCheck
  }

  // Visit span: branch on the STORED row (dated rows change only for the admin tier and are never cleared; legacy
  // rows can gain dates only from an admin). Before the photo upload so a refusal stores nothing.
  const visitEdit = checkEditVisit(existing, readVisitFields(formData), { isAdmin: editGate.isAdmin, today: todayPHT() })
  if ('error' in visitEdit) return { error: visitEdit.error }
  // A legacy row with no stored store that this edit would date needs a store: the store trigger refuses it, so refuse here, before the upload.
  if (!storeId && !existing.store_id && !existing.visit_date && visitEdit.patch.visit_date) return { error: MSG_STORE_REQUIRED }

  // Handle photo
  let photoUrl: string | null = existing.photo_url
  let uploadedUrl: string | null = null
  const file = formData.get('photo') as File | null
  if (file && file.size > 0) {
    const { url, error } = await uploadPhoto(supabase, user.id, file)
    if (error) return { error: `Photo upload failed: ${error}` }
    photoUrl = url
    uploadedUrl = url
  }

  const patch = {
    ...buildFields(formData),
    ...visitEdit.patch,
    photo_url: photoUrl,
  }

  // Always ask for the updated rows back: RLS (or a concurrent delete) can make
  // the UPDATE match 0 rows without an error, and that must never be reported
  // as saved nor recorded as a grammar decision.
  const { data: updatedRows, error } = await supabase
    .from('sa_inspections_sp').update(patch as never).eq('id', id).select('id')

  // An edit onto a live visit of the same SA, store, date and times (an admin changed them): the visit index, before the generic copy
  // (visitDbErrorMessage ignores 23505).
  if (error && isDuplicateVisit(error)) {
    // The refusal means the UPDATE did not commit, so this call's new upload is referenced by nothing.
    await removeUnreferencedUpload(uploadedUrl)
    return { error: MSG_VISIT_EDIT_COLLIDES }
  }
  // The store trigger's two definite refusals (20270102100100: the store passed the read above but not the trigger, e.g. retagged in between):
  // fixed copy, and the same clean-up of this attempt's upload as a collision.
  const storeRefused = storeClientDbErrorMessage(error, MSG_STORE_NOT_OURS_MCDO)
  if (error && storeRefused) {
    await removeUnreferencedUpload(uploadedUrl)
    return { error: storeRefused }
  }
  if (error) return { error: visitDbErrorMessage(error) ?? retiredRefMessage(error) ?? error.message }
  if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
    return { error: 'Nothing was saved — this inspection may have been deleted or you no longer have access. Reload and try again.' }
  }

  // `saved` is the patch this action just wrote (trimmed by buildFields).
  await recordFilingFromForm(formData, {
    kind: 'inspection', surface: 'inspection-mcdo-edit', actor: user.id,
    build: () => ({
      target: { reportRef: inspectionRef('sa_inspections_sp', id) },
      saved: Object.fromEntries(INSPECTION_NARRATIVE_FIELDS.map((k) => [k, patch[k]])),
    }),
  })

  revalidatePath(`/dashboard/reports/securityassistant/mcdonalds/inspection/${id}`)
  return { success: true }
}

// ─── Guard noncompliance helpers (consumed by the SP inspection form) ──────
// These feed the "missed sound-offs" mini-table under the UIR Rating and the
// "incorrect sound-offs" mini-table under the Attendance Rating.

export interface GuardMissedSoundoffRow {
  incident_date: string
  incident_type: string
}

export interface GuardIncorrectSoundoffRow {
  id: string
  work_date: string
  shift: string | null
  status: string
  edit_reason_detail: string | null
  manually_edited_at: string | null
}

const MISSED_INCIDENT_TYPES = [
  'missing_start',
  'missing_end',
  'missed_day_off_soundoff',
  'sa_corrected_no_soundoff',
] as const

export async function getGuardSoundoffNoncompliance(
  guardId: string,
): Promise<{ ok?: true; data?: GuardMissedSoundoffRow[]; error?: string }> {
  // SECURITY: this action takes a bare `guardId` from the client and used to
  // check only `auth.getUser()` — proof of *a* session, not permission to see
  // *this* guard's record. Any signed-in account, including a plain guard,
  // could call it directly (a server action is its own POST endpoint) and
  // pull 30 days of any other guard's missed-soundoff history org-wide,
  // regardless of which SA/detachment they're actually assigned to. Gate to
  // SA/admin the same way every other SA-portal reader does
  // (requireSaOrAdmin, lib/auth.ts). It throws on denial — catch and fold
  // into this function's existing `{ error }` shape rather than letting an
  // uncaught throw surface as an opaque 500 (mirrors
  // app/dashboard/supervisors-portal/roster/actions.ts:requireGuardInScope).
  try {
    await requireSaOrAdmin()
    const view = await requireSectionView('reports-sa')
    if (!view.ok) return { error: view.error }
  } catch (e: any) {
    // requireSaOrAdmin() denies in TWO ways: it THROWS for a wrong role, but it
    // REDIRECTS to /login when there is no session at all — and redirect() signals
    // by throwing a NEXT_REDIRECT digest. A bare catch swallows that, so an
    // unauthenticated caller would get this error string instead of the login
    // page. Re-throw it (CLAUDE.md invariant #7).
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: 'SA or admin access is required.' }
  }

  const supabase = await createClient()

  // Last 30 days (PHT — the view stores incident_date as a date so a plain ISO date works)
  const thirtyDaysAgo = addDaysPHT(todayPHT(), -30)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('v_dtr_noncompliance_incidents')
    .select('incident_date, incident_type')
    .eq('guard_id', guardId)
    .in('incident_type', MISSED_INCIDENT_TYPES)
    .gte('incident_date', thirtyDaysAgo)
    .order('incident_date', { ascending: false })

  if (error) return { error: error.message }
  return { ok: true, data: (data ?? []) as GuardMissedSoundoffRow[] }
}

export async function getGuardIncorrectSoundoffs(
  guardId: string,
): Promise<{ ok?: true; data?: GuardIncorrectSoundoffRow[]; error?: string }> {
  // SECURITY: same hole as getGuardSoundoffNoncompliance above — a bare
  // guardId + only `auth.getUser()` meant any signed-in account, including a
  // plain guard, could pull 30 days of ANY guard's manually-edited-DTR
  // history (edit reasons + who touched the record) org-wide by calling this
  // action directly. Gate to SA/admin; see the comment above for why the
  // catch/return (not a bare throw) matches this function's return shape.
  try {
    await requireSaOrAdmin()
    const view = await requireSectionView('reports-sa')
    if (!view.ok) return { error: view.error }
  } catch (e: any) {
    // requireSaOrAdmin() denies in TWO ways: it THROWS for a wrong role, but it
    // REDIRECTS to /login when there is no session at all — and redirect() signals
    // by throwing a NEXT_REDIRECT digest. A bare catch swallows that, so an
    // unauthenticated caller would get this error string instead of the login
    // page. Re-throw it (CLAUDE.md invariant #7).
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: 'SA or admin access is required.' }
  }

  const supabase = await createClient()

  const thirtyDaysAgo = addDaysPHT(todayPHT(), -30)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dtr_entries')
    .select('id, work_date, shift, status, edit_reason_detail, manually_edited_at')
    .eq('guard_id', guardId)
    .eq('edit_reason_code', 'incorrect_soundoff_data')
    .gte('work_date', thirtyDaysAgo)
    .order('work_date', { ascending: false })

  if (error) return { error: error.message }
  return { ok: true, data: (data ?? []) as GuardIncorrectSoundoffRow[] }
}
