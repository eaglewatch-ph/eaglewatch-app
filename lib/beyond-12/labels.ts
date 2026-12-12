// Plain-English names of the report's fields, in the words the guide's text message uses. Shared by the form's "Needed for Final"
// notes and by the action messages (a queued report's failure is shown on a page that no longer has the form). Client-safe.

export const BEYOND_12_FIELD_LABELS: Readonly<Record<string, string>> = {
  guard_id: 'Guard',
  incident_date: 'Date',
  post_assigned: 'Post assigned',
  reason: 'Reason',
  shift: 'Shift',
  hazard_pay: 'Eligible for hazard pay',
  regular_end_at: 'End time of regular duty',
  time_out_at: 'Time out',
  recalled_guard_id: 'Recalled guard',
  recalled_at: 'Time recalled by supervisor',
  recalled_time_in_at: 'Time in',
  recalled_duty_end_at: 'Recalled guard duty end',
  unmanned_from_at: 'Unmanned from',
}

/** The label of a database field name; an unknown name reads as itself with underscores removed (never blank). */
export function beyond12FieldLabel(field: string): string {
  return BEYOND_12_FIELD_LABELS[field] ?? field.replace(/_/g, ' ')
}

/**
 * Which form input (by `name` prefix) a database field belongs to, so the form can mark it. `regular_end_at` -> `regular_end_time`
 * (the time input carries the aria-invalid flag), a plain field keeps its own name.
 */
export function beyond12InputName(field: string): string {
  return field.endsWith('_at') ? `${field.slice(0, -3)}_time` : field
}
