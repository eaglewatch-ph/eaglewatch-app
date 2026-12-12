// Fixed user text for a refused or lost edit of a movement report (updateMovementTypedFields / updateMovementReport / updateReviewerNotes).
// Hard rules h34 / h14: the database's own message never reaches the screen. The error's code and the constraint / column named in its
// message or details only SELECT one of the constants below; the text returned is always one of those constants.
//
// A write that ended without a real SQLSTATE refusal (a dropped connection, a gateway 5xx, a connection-class code) may have committed:
// those answer outcome-unknown copy and `uncertain: true` so the client repaints once (see isDefiniteRefusal).
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { isOneOpenRbtdViolation } from '@/lib/movements/links'

export type MovementEditErrorShape = { code?: unknown; message?: unknown; details?: unknown; hint?: unknown }
/** 'changes' = a movement-field edit; 'remarks' = the reviewer-notes cell. */
export type MovementEditSubject = 'changes' | 'remarks'

export const EDIT_UNCERTAIN_TEXT = "We couldn't confirm your changes were saved. Refresh the page to check before saving again."
export const REMARKS_UNCERTAIN_TEXT = "We couldn't confirm your remarks were saved. Refresh the page to check before saving again."
export const EDIT_FAILED_TEXT = 'Could not save the changes — nothing was changed. Try again.'
export const REMARKS_FAILED_TEXT = 'Could not save the remarks — nothing was changed. Try again.'
export const EDIT_CHECK_GENERIC_TEXT = "One of the values isn't allowed for this movement — nothing was changed."
export const EDIT_NOT_NULL_GENERIC_TEXT = 'A required field is empty — nothing was changed. Fill it in and save again.'
export const EDIT_FORMAT_TEXT = "One of the values isn't in the expected format — nothing was changed. Check the fields and save again."
export const EDIT_FK_GENERIC_TEXT = 'One of the linked records no longer exists — nothing was changed. Refresh the page and try again.'
export const EDIT_FK_DETACHMENT_TEXT = 'That detachment no longer exists — nothing was changed. Refresh the page and choose another.'
export const EDIT_LOCKED_TEXT = "This movement can't be changed that way — nothing was changed."
export const EDIT_ONE_OPEN_RBTD_TEXT = 'This guard already has an open back-to-duty request. Close it before turning this record into one.'
export const EDIT_VOID_ROW_TEXT = 'This movement is void — its exit sub-reason can no longer be edited.'
export const EDIT_TYPE_PAIR_TEXT = "That movement type can't be applied to this record in its current status — nothing was changed."
export const EDIT_TYPE_NOT_EDITABLE_TEXT = "That movement type can't be set from this form — nothing was changed."
export const EDIT_NOT_FOUND_TEXT = 'That movement no longer exists or you no longer have access to it. Refresh the page.'
export const EDIT_RETRY_TEXT = 'This movement was being changed at the same time — nothing was changed. Try again.'
export const EDIT_ATTACHMENT_TEXT = "One of the attachments isn't one you uploaded — nothing was changed. Upload it again."

const CHECK_TEXT: Record<string, string> = {
  guard_movement_reports_exit_sub_reason_check: "The exit reason isn't allowed for this type of movement — nothing was changed.",
  guard_movement_reports_desirable_check: "The “Desirable?” answer only applies to resignations — nothing was changed.",
  guard_movement_reports_may_reapply_check: "The “May re-apply?” answer only applies to dismissals — nothing was changed.",
  guard_movement_reports_movement_type_check: "That movement type isn't allowed — nothing was changed.",
  guard_movement_reports_rbtd_recommendation_check: "That recommendation isn't allowed — nothing was changed.",
  guard_movement_reports_review_status_check: "That status isn't allowed — nothing was changed.",
}

const NOT_NULL_TEXT: Record<string, string> = {
  detachment_id: 'The detachment is required — nothing was changed. Choose one and save again.',
  effective_date: 'The effective date is required — nothing was changed. Enter it and save again.',
  movement_type: 'The movement type is required — nothing was changed. Choose one and save again.',
}

function textOf(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Which of `known` the error names in its message / details (constraint or column name). Selection only: never echoed. */
function namedIn(error: MovementEditErrorShape, known: readonly string[], quoted = false): string | null {
  const hay = `${textOf(error.message)}\n${textOf(error.details)}`
  // Longest first so a name that is a prefix of another cannot shadow it; a column is matched as its quoted name ("prior_detachment_id" is not "detachment_id").
  const hit = [...known].sort((a, b) => b.length - a.length).find((k) => hay.includes(quoted ? `"${k}"` : k))
  return hit ?? null
}

export function movementEditErrorText(
  error: MovementEditErrorShape,
  status: number | undefined,
  subject: MovementEditSubject = 'changes',
): { error: string; uncertain?: true } {
  const remarks = subject === 'remarks'
  const retired = retiredRefMessage(error)
  if (retired) return { error: retired }

  if (!isDefiniteRefusal(error, status)) {
    return { error: remarks ? REMARKS_UNCERTAIN_TEXT : EDIT_UNCERTAIN_TEXT, uncertain: true }
  }

  const code = textOf(error.code)
  const fallback = remarks ? REMARKS_FAILED_TEXT : EDIT_FAILED_TEXT

  // The one-open-request rule (unique index gmr_one_open_rbtd_per_guard): the editor retyped a row into a second open back-to-duty request.
  if (isOneOpenRbtdViolation(error)) return { error: EDIT_ONE_OPEN_RBTD_TEXT }

  // Trigger / policy refusals (the roster-import return guard, the write-once columns, row-level security).
  if (code === '42501' || code === 'P0001') {
    if (textOf(error.message).includes('attachment is not one you uploaded')) return { error: EDIT_ATTACHMENT_TEXT }
    return { error: EDIT_LOCKED_TEXT }
  }
  // gm_edit_movement's own refusals (#2900): the row is gone or hidden (P0002), a concurrent change moved its guard (55000), and the
  // 22023 reasons it names in its message. Selection only: the message is never echoed.
  if (code === 'P0002') return { error: EDIT_NOT_FOUND_TEXT }
  if (code === '55000') return { error: EDIT_RETRY_TEXT }
  if (code === '22023') {
    const msg = textOf(error.message)
    if (msg.includes('void_row')) return { error: EDIT_VOID_ROW_TEXT }
    if (msg.includes('type_pair')) return { error: EDIT_TYPE_PAIR_TEXT }
    if (msg.includes('type_not_editable')) return { error: EDIT_TYPE_NOT_EDITABLE_TEXT }
    // forbidden_key: the app never sends one; a refusal here is a locked column, not a value the editor can fix.
    return { error: EDIT_LOCKED_TEXT }
  }
  // The reviewer-notes cell writes one nullable text column: no value-level constraint can fire, so anything else is the generic sentence.
  if (remarks) return { error: fallback }

  if (code === '23514') {
    const name = namedIn(error, Object.keys(CHECK_TEXT))
    return { error: name ? CHECK_TEXT[name] : EDIT_CHECK_GENERIC_TEXT }
  }
  if (code === '23502') {
    const column = namedIn(error, Object.keys(NOT_NULL_TEXT), true)
    return { error: column ? NOT_NULL_TEXT[column] : EDIT_NOT_NULL_GENERIC_TEXT }
  }
  if (code === '23503') {
    return { error: /detachment/i.test(`${textOf(error.message)}\n${textOf(error.details)}`) ? EDIT_FK_DETACHMENT_TEXT : EDIT_FK_GENERIC_TEXT }
  }
  // Class 22 (data exception): a date, number or uuid the column cannot take.
  if (code.startsWith('22')) return { error: EDIT_FORMAT_TEXT }
  return { error: fallback }
}
