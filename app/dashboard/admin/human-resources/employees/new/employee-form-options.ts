// Canonical option lists for the employee form's constrained <select> fields,
// plus the helper that preserves a stored value that falls outside its list.
//
// Why this exists: the form is shared by Create + Edit and uses native HTML5
// `required` selects. When an existing record's stored value isn't one of the
// canonical options (e.g. religion = 'Other' / 'Muslim' / 'Aglipayan', or any
// legacy free-text value), the <select> falls back to the empty option, which
// (a) silently drops the real value on save and (b) fails the `required` check
// — and because the field can live on a hidden tab, the failure is invisible.
// Mirrors the existing inline guard on the `position` select.

export const GENDER_OPTIONS = [
  { value: 'male', label: 'Male' },
  { value: 'female', label: 'Female' },
] as const

export const CIVIL_STATUS_OPTIONS = [
  { value: 'single', label: 'Single' },
  { value: 'married', label: 'Married' },
  { value: 'widowed', label: 'Widowed' },
  { value: 'separated', label: 'Separated' },
  { value: 'divorced', label: 'Divorced' },
] as const

// SEED SOURCE ONLY. The Religion field is a managed option list now (the
// 'religion' list, loaded by the employee pages), so the form no longer renders
// this array. It stays as the list the seed migration was written from.
export const RELIGION_OPTIONS = [
  'Roman Catholic', 'Islam', 'Iglesia ni Cristo', 'Born Again Christian',
  'Protestant', 'Baptist', 'Evangelical', 'Seventh Day Adventist',
  'Church of Christ', 'Buddhist', 'Others',
] as const

export const EMPLOYMENT_TYPE_OPTIONS = [
  { value: 'office_employee', label: 'Office Employee' },
  { value: 'field_employee', label: 'Field Employee' },
] as const

export const GENDER_VALUES = GENDER_OPTIONS.map((o) => o.value)
export const CIVIL_STATUS_VALUES = CIVIL_STATUS_OPTIONS.map((o) => o.value)
export const EMPLOYMENT_TYPE_VALUES = EMPLOYMENT_TYPE_OPTIONS.map((o) => o.value)

// Canonical positions, grouped exactly as the form renders them. The form's
// <optgroup> markup is generated FROM this list rather than mirroring it by
// hand: the two copies drifted before (the markup and the constant both
// carried "Asst. Detachment Commander", which matched neither
// `detachment_supervisors.position` nor anything in POSITION_TO_TYPE's
// supervisory set), and a position that is in the dropdown but not in
// POSITION_TO_TYPE silently classifies the person as a guard on save.
//
// The supervisory group is the `Position` union from lib/allowance/types.ts —
// the same vocabulary `detachment_supervisors` uses — so a supervisor's
// detachment title round-trips through this form unchanged.
export const POSITION_OPTION_GROUPS = [
  { label: 'Guard', options: ['Security Guard', 'Reliever'] },
  {
    label: 'Supervisor',
    options: [
      'Detachment Commander', 'Assistant Detachment Commander',
      'Supervisor', 'Supervisor Reliever',
    ],
  },
  // Support roles hold a fixed post and route to the 'guard' bucket, but stay
  // assignable to a detachment — see the note on POSITION_TO_TYPE.
  { label: 'Support', options: ['Safety Marshal', 'CCTV'] },
  { label: 'Security Assistant', options: ['Security Assistant'] },
  // Head office. These three strings are what `buildOfficeStaffInsert` writes.
  { label: 'Office', options: ['Administrator', 'Department Manager', 'Super Admin'] },
] as const

export const POSITION_OPTIONS: readonly string[] =
  POSITION_OPTION_GROUPS.flatMap((g) => [...g.options])

/**
 * Returns the stored value to inject as an extra <option> when it is non-empty
 * and not already one of the canonical option values; otherwise null.
 *
 * Matching is exact (case-sensitive) because the injected option must carry the
 * exact stored string so the <select> selects it and re-submits it unchanged —
 * preserving the data rather than normalizing it.
 */
export function preservedOption(
  value: string | null | undefined,
  among: readonly string[],
): string | null {
  if (!value) return null
  return among.includes(value) ? null : value
}
