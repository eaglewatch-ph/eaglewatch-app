// Pure FormData → employee-fields parsing for the shared Create/Edit employee
// form. Extracted from actions.ts so it can be unit-tested (a `'use server'`
// module may only export async server actions, so these sync helpers can't
// live there).

import type {
  EmployeeGender, EmployeeCivilStatus,
  EmploymentType, EmployeeStatus,
} from '@/types/master-lists'
import { buildFullName, employeeTypeFromPosition, normalizeSuffix } from '@/lib/employees'
import type { EmployeeType } from '@/types/master-lists'
import { canonicalizeTravelTime } from '@/lib/accessibility/travel-capture'

export function str(fd: FormData, key: string): string | null {
  const v = (fd.get(key) as string)?.trim()
  return v || null
}
export function num(fd: FormData, key: string): number | null {
  const v = fd.get(key) as string
  return v ? Number(v) : null
}
export function travelTime(fd: FormData, key: string): string | null {
  const v = str(fd, key)
  if (v === null) return null
  return canonicalizeTravelTime(v) ?? v
}

export function parseEmployee(formData: FormData) {
  const first_name  = str(formData, 'first_name')
  const middle_name = str(formData, 'middle_name')
  const last_name   = str(formData, 'last_name')
  // Drop "no value" placeholders (N/A or None, -, …) so they're never stored in
  // the suffix column or baked into full_name. See normalizeSuffix.
  const suffix      = normalizeSuffix(str(formData, 'suffix'))
  const position    = str(formData, 'position')

  // Multi-email support: the form posts one or more `emails[]` values plus
  // (optionally) a primary `email`. We treat the primary as the canonical
  // login email and store any extras in the `emails` array column. Both are
  // checked when matching a Google sign-in to a guard.
  const emailEntries = formData.getAll('emails[]') as string[]
  const primaryFromForm = str(formData, 'email')
  const cleaned = Array.from(new Set(
    [...emailEntries, ...(primaryFromForm ? [primaryFromForm] : [])]
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.toLowerCase()),
  ))
  const email = cleaned[0] ?? null
  const extras = cleaned.slice(1)

  return {
    employee_type: employeeTypeFromPosition(position),
    guard_code:    str(formData, 'guard_code'),
    is_non_confirming: formData.get('is_non_confirming') === 'on',

    first_name,
    middle_name,
    last_name,
    suffix,
    full_name: buildFullName({ first_name, middle_name, last_name, suffix }) || null,
    gender:         (str(formData, 'gender') as EmployeeGender | null) ?? null,
    birth_date:     str(formData, 'birth_date'),
    height_feet:    num(formData, 'height_feet'),
    height_inches:  num(formData, 'height_inches'),
    civil_status:   (str(formData, 'civil_status') as EmployeeCivilStatus | null) ?? null,
    religion:       str(formData, 'religion'),
    educational_attainment: str(formData, 'educational_attainment'),
    employment_type: (str(formData, 'employment_type') as EmploymentType | null) ?? null,
    contact_number: str(formData, 'contact_number'),
    email,
    emails:         extras,
    photo_url:      str(formData, 'photo_url'),

    street:      str(formData, 'street'),
    barangay:    str(formData, 'barangay'),
    city:        str(formData, 'city'),
    province:    str(formData, 'province'),
    postal_code: str(formData, 'postal_code'),
    address_is_current: formData.get('address_is_current') === 'on',
    mode_of_transportation: str(formData, 'mode_of_transportation'),
    // TravelDurationInput posts the canonical "NN mins" form; legacy free text
    // that the parser can still read is normalised on the way through, and
    // anything it can't read is passed along untouched rather than dropped.
    travel_time: travelTime(formData, 'travel_time'),
    address_is_confirmed: formData.get('address_is_confirmed') === 'on',

    store_id:      str(formData, 'store_id'),
    detachment_id: str(formData, 'detachment_id'),
    position,
    shift:         (str(formData, 'shift') as 'DS' | 'NS' | null) ?? null,

    gss_number: str(formData, 'gss_number'),
    status: (str(formData, 'status') as EmployeeStatus | null) ?? 'new_guard',

    // Group A memorandums — single-value free-form text fields.
    // See migration 20260520120000_employees_group_a_memos.sql.
    language:       str(formData, 'language'),
    skills:         str(formData, 'skills'),
    health:         str(formData, 'health'),

    // Profile fields
    build:          str(formData, 'build'),
    personality:    str(formData, 'personality'),
    writing:        str(formData, 'writing'),
    temporary_residence: str(formData, 'temporary_residence'),
    frequency_of_seeing_wife: str(formData, 'frequency_of_seeing_wife'),
    father_name:    str(formData, 'father_name'),
    father_occupation: str(formData, 'father_occupation'),
    mother_name:    str(formData, 'mother_name'),
    mother_occupation: str(formData, 'mother_occupation'),
    sss_number:     str(formData, 'sss_number'),
    bir_tin:        str(formData, 'bir_tin'),
    philhealth_prn: str(formData, 'philhealth_prn'),
    hdmf_id:        str(formData, 'hdmf_id'),
    atm_bank_name:  str(formData, 'atm_bank_name'),
    atm_number:     str(formData, 'atm_number'),
    atm_card_number: str(formData, 'atm_card_number'),
    start_date:     str(formData, 'start_date'),
    end_date:       str(formData, 'end_date'),
    net_worth:      num(formData, 'net_worth'),
    with_atm:       formData.get('with_atm') === 'on',
    latest_uniform_release: str(formData, 'latest_uniform_release'),
    latest_vitamins_release: str(formData, 'latest_vitamins_release'),
    distance_from_home: str(formData, 'distance_from_home'),
    pre_orientation_score: str(formData, 'pre_orientation_score'),
    supervisor_appraisal_score: str(formData, 'supervisor_appraisal_score'),
    regularization_date: str(formData, 'regularization_date'),

    user_id: str(formData, 'user_id'),
    // Alias login accounts (same physical person). Posted by the edit-mode
    // LinkedAccountsManager as repeated `linked_user_ids[]` hidden inputs.
    linked_user_ids: (formData.getAll('linked_user_ids[]') as string[])
      .map((s) => s.trim())
      .filter(Boolean),
  }
}

// Checkbox-backed fields the edit form may render. An unchecked checkbox posts
// nothing, so the field's absence can't distinguish "off" from "not rendered".
// Each checkbox the form RENDERS emits a hidden `<name>_present` sentinel
// (mirroring the `linked_user_ids_present` pattern) so updateEmployee can tell
// the two apart. Checkboxes the form never renders (with_atm, is_non_confirming)
// carry no sentinel and must be left untouched on a partial save.
const CHECKBOX_FIELDS = new Set([
  'is_non_confirming', 'address_is_current', 'address_is_confirmed', 'with_atm',
])

// Pick only the keys that were actually present in the FormData. Used by
// updateEmployee so a partial form submission (e.g. someone editing just the
// email on the Personal tab) never blanks out fields that weren't rendered.
export function pickPresent(formData: FormData, parsed: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed)) {
    // emails[] / email come from a multi-input widget — always carry them
    // through together because we re-derive primary + extras from them.
    if (k === 'emails' || k === 'email') {
      if (formData.has('emails[]') || formData.has('email')) out[k] = v
      continue
    }
    // Checkbox-backed booleans: the parsed value is authoritative only when the
    // form rendered the checkbox, signalled by a `<name>_present` sentinel.
    // Without the sentinel (e.g. with_atm / is_non_confirming, which this form
    // never renders) the field is absent, not "off" — leave the stored value
    // untouched so a partial save doesn't clobber it to false.
    if (CHECKBOX_FIELDS.has(k)) {
      if (formData.has(`${k}_present`)) out[k] = v
      continue
    }
    // employee_type isn't a form field — it's derived from `position`. Carry it
    // (so changing position moves the record between guard/supervisor/sa
    // buckets) only when a non-empty position was actually submitted. An empty
    // or absent position must NOT reset the stored type to the 'guard' fallback.
    if (k === 'employee_type') {
      if ((formData.get('position') as string | null)?.trim()) out[k] = v
      continue
    }
    // full_name is derived in parseEmployee from first/middle/last/suffix.
    // Only carry it if at least one of those name parts was submitted.
    if (k === 'full_name') {
      if (formData.has('first_name') || formData.has('middle_name') || formData.has('last_name') || formData.has('suffix')) {
        out[k] = v
      }
      continue
    }
    // linked_user_ids only exists in the edit-mode LinkedAccountsManager, which
    // posts a hidden `linked_user_ids_present` sentinel so we can tell "manager
    // submitted an empty list" (clear all aliases) from "manager not rendered"
    // (a partial save that must not touch links).
    if (k === 'linked_user_ids') {
      if (formData.has('linked_user_ids_present')) out[k] = v
      continue
    }
    if (formData.has(k)) out[k] = v
  }
  return out
}

export const POSITION_RECORD_CHANGED_MESSAGE =
  'This record changed while you were editing — reload and try again.'
export const POSITION_CROSS_CLASS_MESSAGE =
  "Use 'Change role' on the profile to move someone between Guard, Supervisor and Security Assistant — it keeps their history, login access and detachment slots in step."
export const POSITION_OFFICE_FIELD_MESSAGE =
  "A position change can't move someone between office and field staff — it would change what kind of record they are. Pick a position in the same group."

export type PositionWriteDecision =
  /** Leave position and employee_type out of the update entirely. */
  | { kind: 'omit' }
  /** Write the new position only, as a compare-and-set against the snapshot. */
  | { kind: 'cas'; storedPosition: string | null; storedType: string }
  | { kind: 'refuse'; error: string }

/**
 * What the edit form may do with a submitted position. The form NEVER writes
 * employee_type: it used to derive it from position on every save, which
 * silently reverted a promoted Security Assistant whose position still read
 * "Security Guard". Moving someone between guard / supervisor / SA is the
 * profile's "Change role" (lib/employees/reclassify.ts), which keeps history,
 * login roles and detachment slots in step.
 *
 * "Same class" = the class of the NEW position against the STORED
 * employee_type (not against the stored position), so a record whose title and
 * type disagree can pick the title that matches its type to heal itself.
 * Assumes positionSaveError already vetted the submitted title.
 */
export function decidePositionWrite(args: {
  present: boolean
  submitted: string | null
  storedPosition: string | null
  storedType: string | null
}): PositionWriteDecision {
  const submitted = (args.submitted ?? '').trim()
  const stored = (args.storedPosition ?? '').trim()
  if (!args.present || submitted === '' || submitted === stored) return { kind: 'omit' }
  const storedType = args.storedType
  // No stored type to compare against (should not exist): refuse rather than guess.
  if (!storedType) return { kind: 'refuse', error: POSITION_RECORD_CHANGED_MESSAGE }
  const newType: EmployeeType = employeeTypeFromPosition(submitted, storedType as EmployeeType)
  if (newType === storedType) {
    return { kind: 'cas', storedPosition: args.storedPosition, storedType }
  }
  if (newType === 'office' || storedType === 'office') {
    return { kind: 'refuse', error: POSITION_OFFICE_FIELD_MESSAGE }
  }
  return { kind: 'refuse', error: POSITION_CROSS_CLASS_MESSAGE }
}
