// Shared payload builder for guard-movement form submissions. Both the admin
// `adminSubmitMovement` and the supervisor `submitGuardMovement` actions feed
// the same FormData shape through here, so the typed columns stay in sync.

import { safeExtension } from '@/lib/storage/safe-extension'
import { MOVEMENT_DOCUMENTS_BUCKET, privateRef } from '@/lib/movements/attachment-ref'
import { PATERNITY_LEAVE_MAX_DAYS, MATERNITY_LEAVE_MAX_DAYS, daysInclusive } from
  '@/app/dashboard/admin/deployment/guard-movement/forms/shared/form-validation'
import { countRbtdViolations, mapLeaveTypeForCompliance } from '@/lib/leave/compliance'
import { EXIT_SUB_REASON_LABEL, EXIT_SUB_REASON_MOVEMENT_TYPES } from '@/lib/movements/labels'
import { phtLocalToIso } from '@/lib/datetime/pht'

export const ALL_MOVEMENT_TYPES = [
  'new_guard', 'for_interview', 'for_ojt', 'assignment_order',
  'on_educational_leave', 'on_vacation_leave', 'on_paternity_leave', 'on_maternity_leave',
  'on_201_completion_leave', 'on_training_leave', 'on_emergency_leave', 'on_sick_leave',
  'under_investigation', 'suspended', 'awol_confirmed', 'awol_unverified',
  'awol_notice_sent', 'awol_permanent',
  'on_duty_borrowed',
  'backout', 'resigned', 'deceased', 'dismissed', 'request_back_to_duty',
] as const

// Types that REQUIRE an end_date (drives duration bars on the movement
// calendar and the AWOL Unverified detector). AWOL Verified is intentionally
// NOT in this set — once a guard is AWOL, there's no scheduled return; admin
// closes the row by filing a follow-up movement (back-to-duty, dismissal, etc.).
export const REQUIRES_END = new Set<string>([
  'under_investigation','suspended',
  'on_sick_leave','on_emergency_leave','on_vacation_leave',
  'on_paternity_leave','on_maternity_leave','on_training_leave',
  'on_201_completion_leave','on_educational_leave','on_duty_borrowed',
])

export type ParsedMovement = {
  ok: true
  payload: Record<string, unknown>
  attachments: { field: string; column: string; files: File[] }[]
} | { ok: false; error: string }

function getStr(fd: FormData, key: string): string {
  const v = fd.get(key)
  return typeof v === 'string' ? v : ''
}

function getOpt(fd: FormData, key: string): string | null {
  const v = getStr(fd, key)
  return v.length > 0 ? v : null
}

/**
 * A `datetime-local` field: the form posts a bare PHT wall-clock
 * ("YYYY-MM-DDTHH:mm"). Anchor it to +08:00 before it reaches the timestamptz
 * column — an unlabelled value is read as UTC, i.e. 8h late. `phtLocalToIso`
 * is idempotent, so a value that already names its zone passes through.
 */
function getPhtTimestamp(fd: FormData, key: string): string | null {
  return phtLocalToIso(getOpt(fd, key))
}

function getInt(fd: FormData, key: string): number | null {
  const v = getStr(fd, key)
  if (!v) return null
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : null
}

function getJson(fd: FormData, key: string): unknown | null {
  const v = getStr(fd, key)
  if (!v) return null
  try { return JSON.parse(v) } catch { return null }
}

function getBoolFlag(fd: FormData, key: string): boolean | null {
  const v = getStr(fd, key)
  if (v === '1' || v === 'true') return true
  if (v === '0' || v === 'false') return false
  return null
}

// getBool is used for the new snake_case RBTD fields (Phase 2-4) that the
// form sets via fd.set('rbtd_x_y', 'true'/'false'). Unlike getBoolFlag it
// lowercases first and returns null for empty strings.
function getBool(fd: FormData, name: string): boolean | null {
  const v = fd.get(name)
  if (v === null || v === undefined) return null
  const s = String(v).trim().toLowerCase()
  if (s === '') return null
  return s === 'true'
}

// Build the row that gets inserted into guard_movement_reports.
// Returns { ok: false, error } on validation failure (paternity / maternity
// caps, missing required field, end < start).
export function parseMovementPayload(formData: FormData): ParsedMovement {
  const guardId        = getStr(formData, 'guardId')
  const detachmentId   = getStr(formData, 'detachmentId')
  const movementType   = getStr(formData, 'movementType')
  const effectiveDate  = getStr(formData, 'effectiveDate')
  const expectedReturn = getStr(formData, 'expectedReturn')
  const notes          = getOpt(formData, 'notes')
  const reviewerNotes  = getOpt(formData, 'reviewerNotes')

  if (!guardId)        return { ok: false, error: 'Guard is required.' }
  if (!detachmentId)   return { ok: false, error: 'Detachment is required.' }
  if (!effectiveDate)  return { ok: false, error: 'Effective date is required.' }
  if (!(ALL_MOVEMENT_TYPES as readonly string[]).includes(movementType)) {
    return { ok: false, error: 'Invalid movement type.' }
  }

  if (REQUIRES_END.has(movementType) && !expectedReturn) {
    return { ok: false, error: 'End date is required for this movement type.' }
  }

  if (expectedReturn && expectedReturn < effectiveDate) {
    return { ok: false, error: 'End date must be on or after start date.' }
  }

  if (movementType === 'on_paternity_leave' && expectedReturn) {
    const days = daysInclusive(effectiveDate, expectedReturn)
    if (days > PATERNITY_LEAVE_MAX_DAYS) {
      return { ok: false, error: `Paternity leave is capped at ${PATERNITY_LEAVE_MAX_DAYS} days by law.` }
    }
  }

  if (movementType === 'on_maternity_leave' && expectedReturn) {
    const days = daysInclusive(effectiveDate, expectedReturn)
    if (days > MATERNITY_LEAVE_MAX_DAYS) {
      return { ok: false, error: `Maternity leave is capped at ${MATERNITY_LEAVE_MAX_DAYS} days by law.` }
    }
  }

  if (movementType === 'request_back_to_duty') {
    const rec = getStr(formData, 'rbtdRecommendation')
    if (rec !== 'back_to_duty' && rec !== 'do_not_return') {
      return { ok: false, error: 'Recommendation is required for Request Back to Duty.' }
    }
  }

  const payload: Record<string, unknown> = {
    guard_id:        guardId,
    detachment_id:   detachmentId,
    movement_type:   movementType,
    effective_date:  effectiveDate,
    expected_return: expectedReturn || null,
    notes,
    reviewer_notes:  reviewerNotes,
  }

  // Common
  const shift = getStr(formData, 'shift')
  if (shift === 'DS' || shift === 'NS') payload.shift = shift

  // Under Investigation
  if (movementType === 'under_investigation') {
    payload.ui_deviation = getOpt(formData, 'uiDeviation')
    const recDate = getOpt(formData, 'uiRecommendedReturnDate')
    if (recDate) payload.ui_recommended_return_date = recDate
  }

  // Exit sub-reason (resigned / dismissed / backout / awol_permanent) —
  // optional; validated against the taxonomy so a stale client can't hand the
  // DB CHECK an unknown value and surface a raw constraint error.
  if (EXIT_SUB_REASON_MOVEMENT_TYPES.has(movementType)) {
    const sub = getOpt(formData, 'exitSubReason')
    if (sub != null) {
      if (!Object.prototype.hasOwnProperty.call(EXIT_SUB_REASON_LABEL, sub)) {
        return { ok: false, error: 'Unrecognized exit sub-reason.' }
      }
      payload.exit_sub_reason = sub
    }
  }

  // Desirable? (resignations only) — a plain binary checkbox feeding the
  // Deployment Statistics desirable/undesirable split. ALWAYS written for a
  // resignation, whatever the filing surface sends: unticked/absent = false =
  // undesirable (owner ruling 2026-08-17). NULL in the DB is reserved for
  // rows that predate the checkbox — a post-ship filing must never leave it
  // unanswered, or the stats dims silently under-count.
  if (movementType === 'resigned') {
    payload.desirable = getStr(formData, 'desirable') === 'true'
  }

  // May re-apply? (dismissals only) — the dismissal mirror of the flag above,
  // feeding the Deployment Statistics may-reapply/blacklisted split. Same
  // coercion rule: ALWAYS written for a dismissal, unticked/absent = false =
  // blacklisted (owner ruling 2026-08-24). NULL in the DB is reserved for
  // rows that predate the checkbox.
  if (movementType === 'dismissed') {
    payload.may_reapply = getStr(formData, 'mayReapply') === 'true'
  }

  // Suspension
  if (movementType === 'suspended') {
    payload.susp_deviation    = getOpt(formData, 'suspDeviation')
    const ret = getBoolFlag(formData, 'suspReturnAfter')
    if (ret !== null) payload.susp_return_after = ret
  }

  // Sick Leave
  if (movementType === 'on_sick_leave') {
    payload.sl_time_texted_supv      = getOpt(formData, 'slTimeTextedSupv')
    payload.sl_time_called_supv      = getOpt(formData, 'slTimeCalledSupv')
    payload.sl_called_by             = getOpt(formData, 'slCalledBy')
    payload.sl_answered_by           = getOpt(formData, 'slAnsweredBy')
    payload.sl_called_at             = getOpt(formData, 'slCalledAt')
    payload.sl_sakit                 = getOpt(formData, 'slSakit')
    payload.sl_planned_medicine      = getOpt(formData, 'slPlannedMedicine')
    payload.sl_used_medicine         = getOpt(formData, 'slUsedMedicine')
    payload.sl_count_3mo             = getInt(formData, 'slCount3mo')
    payload.sl_duty_count_before_leave = getOpt(formData, 'slDutyCountBeforeLeave')
    payload.sl_kailangan             = getOpt(formData, 'slKailangan')
    payload.sl_evidence              = getOpt(formData, 'slEvidence')
  }

  // Emergency Leave
  if (movementType === 'on_emergency_leave') {
    payload.el_time_texted_supv      = getOpt(formData, 'elTimeTextedSupv')
    payload.el_time_called_supv      = getOpt(formData, 'elTimeCalledSupv')
    payload.el_called_by             = getOpt(formData, 'elCalledBy')
    payload.el_answered_by           = getOpt(formData, 'elAnsweredBy')
    payload.el_called_at             = getOpt(formData, 'elCalledAt')
    payload.el_emergency             = getOpt(formData, 'elEmergency')
    payload.el_planned_medicine      = getOpt(formData, 'elPlannedMedicine')
    payload.el_used_medicine         = getOpt(formData, 'elUsedMedicine')
    payload.el_count_3mo             = getInt(formData, 'elCount3mo')
    payload.el_duty_count_before_leave = getOpt(formData, 'elDutyCountBeforeLeave')
    payload.el_kailangan             = getOpt(formData, 'elKailangan')
    payload.el_evidence              = getOpt(formData, 'elEvidence')
  }

  // Shared screening criteria (SL/EL/Pat/Mat). The four policy-screening
  // criteria are now captured at leave-filing time and carried over to the
  // RBTD form. Forms set these keys directly in snake_case via fd.set, so no
  // camelCase→snake_case translation is needed.
  if (
    movementType === 'on_sick_leave' ||
    movementType === 'on_emergency_leave' ||
    movementType === 'on_paternity_leave' ||
    movementType === 'on_maternity_leave'
  ) {
    payload.scr_texted_supv           = getBool(formData, 'scr_texted_supv')
    payload.scr_texted_at             = getPhtTimestamp(formData, 'scr_texted_at')
    payload.scr_texted_person         = getOpt(formData, 'scr_texted_person')
    payload.scr_texted_attachment_url = getOpt(formData, 'scr_texted_attachment_url')
    payload.scr_called_supv           = getBool(formData, 'scr_called_supv')
    payload.scr_called_at             = getPhtTimestamp(formData, 'scr_called_at')
    payload.scr_called_person         = getOpt(formData, 'scr_called_person')
    payload.scr_called_attachment_url = getOpt(formData, 'scr_called_attachment_url')
    payload.scr_proof_presented       = getBool(formData, 'scr_proof_presented')
    payload.scr_proof_attachment_url  = getOpt(formData, 'scr_proof_attachment_url')
  }

  // Vacation Leave
  if (movementType === 'on_vacation_leave') {
    payload.vl_location_during_leave = getOpt(formData, 'vlLocationDuringLeave')
  }

  // Training Leave
  if (movementType === 'on_training_leave') {
    payload.tl_course_type        = getOpt(formData, 'tlCourseType')
    payload.tl_training_school    = getOpt(formData, 'tlTrainingSchool')
  }

  // On Duty - Borrowed
  if (movementType === 'on_duty_borrowed') {
    payload.borrowed_to_detachment_id = getOpt(formData, 'borrowedToDetachmentId')
  }

  // Request Back to Duty
  if (movementType === 'request_back_to_duty') {
    payload.rbtd_leave_type             = getOpt(formData, 'rbtdLeaveType')
    payload.rbtd_duty_count_before_leave = getOpt(formData, 'rbtdDutyCountBeforeLeave')
    payload.rbtd_sl_el_count_30d        = getInt(formData, 'rbtdSlElCount30d')
    payload.rbtd_leave_start            = getOpt(formData, 'rbtdLeaveStart')
    payload.rbtd_leave_end              = getOpt(formData, 'rbtdLeaveEnd')
    payload.rbtd_leave_reason           = getOpt(formData, 'rbtdLeaveReason')
    payload.rbtd_time_texted_supv       = getPhtTimestamp(formData, 'rbtdTimeTextedSupv')
    payload.rbtd_time_called_supv       = getPhtTimestamp(formData, 'rbtdTimeCalledSupv')
    payload.rbtd_third_day_update_count = getInt(formData, 'rbtdThirdDayUpdateCount')
    payload.rbtd_proof_presented        = getOpt(formData, 'rbtdProofPresented')
    payload.rbtd_violation              = getOpt(formData, 'rbtdViolation')
    payload.rbtd_recommendation         = getOpt(formData, 'rbtdRecommendation')

    // New fields added in Phases 2-4. These keys arrive on FormData already in
    // snake_case (the form sets them directly via fd.set('rbtd_x_y', ...)) so
    // no camelCase→snake_case translation is needed.

    // Tab 1 — readiness
    payload.rbtd_uniform_ppe_ok = getBool(formData, 'rbtd_uniform_ppe_ok')
    payload.rbtd_grooming_ok    = getBool(formData, 'rbtd_grooming_ok')

    // Tab 2 — Criterion 1: Texted supervisor ("person who received" is now free
    // text — the old uuid picker was unreliable).
    payload.rbtd_texted_supv             = getBool(formData, 'rbtd_texted_supv')
    payload.rbtd_texted_person_name      = getOpt(formData, 'rbtd_texted_person_name')
    payload.rbtd_texted_attachment_url   = getOpt(formData, 'rbtd_texted_attachment_url')

    // Tab 2 — Criterion 2: Called supervisor
    payload.rbtd_called_supv             = getBool(formData, 'rbtd_called_supv')
    payload.rbtd_called_person_name      = getOpt(formData, 'rbtd_called_person_name')
    payload.rbtd_called_attachment_url   = getOpt(formData, 'rbtd_called_attachment_url')

    // Tab 2 — Criterion 4: Proof presented (boolean)
    payload.rbtd_proof_presented_bool    = getBool(formData, 'rbtd_proof_presented_bool')
    payload.rbtd_proof_attachment_url    = getOpt(formData, 'rbtd_proof_attachment_url')

    // Tab 3 — Discipline endorsement
    payload.rbtd_ias_record_id           = getOpt(formData, 'rbtd_ias_record_id')
    payload.rbtd_guard_explanation_url   = getOpt(formData, 'rbtd_guard_explanation_url')
    payload.rbtd_eligible_hazard_pay     = getBool(formData, 'rbtd_eligible_hazard_pay')
    payload.rbtd_atd_attachment_url      = getOpt(formData, 'rbtd_atd_attachment_url')
    payload.rbtd_return_to_office_at     = getPhtTimestamp(formData, 'rbtd_return_to_office_at')

    // Server-side violation count + discipline-case flag. Never trust client values.
    // countRbtdViolations is pure + capped at 4.
    const violationCount = countRbtdViolations({
      textedSupv:           payload.rbtd_texted_supv === true,
      calledSupv:           payload.rbtd_called_supv === true,
      thirdDayActualCount:  (payload.rbtd_third_day_update_count as number | null) ?? 0,
      leaveDurationDays:    getInt(formData, 'rbtd_leave_duration_days') ?? 0,
      leaveType:            mapLeaveTypeForCompliance(payload.rbtd_leave_type as string | null),
      proofPresented:       payload.rbtd_proof_presented_bool === true,
    })
    payload.rbtd_violation_count = violationCount

    // rbtd_is_discipline_case = violationCount > 0 OR priorAwol. The priorAwol
    // flag is enriched onto FormData by submit.ts (it needs DB access) using a
    // reserved key '__prior_awol__'. This keeps payload.ts pure (no DB calls).
    const priorAwol = formData.get('__prior_awol__') === 'true'
    payload.rbtd_is_discipline_case = violationCount > 0 || priorAwol
  }

  // Sub-data (Recalled / Extended)
  const recalled = getJson(formData, 'recalledGuardData')
  const extended = getJson(formData, 'extendedGuardData')
  if (recalled) payload.recalled_guard_data = recalled
  if (extended) payload.extended_guard_data = extended

  // Attachment uploads — caller handles uploading and writing the resulting URL
  // to the typed column. Returned here so the action knows which file fields
  // belong on which column.
  // For each, the form may pass either:
  //   - a pre-uploaded URL on the typed column (browser-direct upload, fast on
  //     mobile because the action doesn't have to relay the file); the URL
  //     lands directly on payload[column] and skips the attachment list, OR
  //   - the raw File(s) on the legacy field, which the action uploads via
  //     uploadAttachment.
  const attachments: { field: string; column: string; files: File[] }[] = []
  const collect = (field: string, column: string) => {
    // Prefer a pre-uploaded URL on the typed column.
    const url = getOpt(formData, column)
    if (url) { payload[column] = url; return }
    const files = formData.getAll(field) as File[]
    const real = files.filter((f) => f && f.size > 0)
    if (real.length > 0) attachments.push({ field, column, files: real })
  }
  collect('plMarriageCert', 'pl_marriage_cert_url')
  collect('mlBirthCert',    'ml_birth_cert_url')
  collect('vlProofTicket',  'vl_proof_ticket_url')
  collect('tlAttachment',   'tl_attachment_url')
  collect('elAttachment',   'el_attachment_url')
  collect('slAttachment',   'sl_attachment_url')
  collect('uiExplanation',  'ui_explanation_url')
  collect('uiIas',          'ui_ias_url')
  collect('uiOthers',       'ui_others_url')
  collect('awolAttachment', 'awol_attachment_url')
  collect('rbtdAttachment', 'rbtd_attachment_url')

  return { ok: true, payload, attachments }
}

// Upload a single attachment file to the PRIVATE movement-documents bucket and return its stored reference (movement-documents/<key>).
// Key layout guard-movements/<slot>/<uid>/<ts>-<id>.<ext> is what the bucket INSERT policy admits (migration 20261019122100).
export async function uploadAttachment(
  supabase: any,
  userId: string,
  file: File,
  prefix: string,
): Promise<string | null> {
  if (!file || file.size === 0) return null
  const ext = safeExtension(file, 'jpg')
  const path = `guard-movements/${prefix}/${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  const { error } = await supabase.storage.from(MOVEMENT_DOCUMENTS_BUCKET).upload(path, file, { contentType: file.type })
  if (error) return null
  return privateRef(path)
}
