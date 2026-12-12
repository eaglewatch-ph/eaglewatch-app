// lib/movements/labels.ts
//
// Server-safe canonical source for MOVEMENT_LABEL + MOVEMENT_COLOR.
//
// Other modules (NewMovementModal, GuardMovementSection, roster/constants,
// guard-movement-config) re-import from here. Do not import from any
// 'use client' module in this file.

/**
 * Human-readable label for each of the 22 movement types.
 * Keys match the guard_movement_reports.movement_type CHECK constraint
 * (migration 20260423104437_guard_movement_types_superset.sql).
 */
export const MOVEMENT_LABEL: Record<string, string> = {
  new_guard:               'New Guard',
  for_interview:           'For Interview',
  for_ojt:                 'For OJT',
  assignment_order:        'Assignment Order',
  on_educational_leave:    'Educational Leave',
  on_vacation_leave:       'Vacation Leave',
  on_paternity_leave:      'Paternity Leave',
  on_maternity_leave:      'Maternity Leave',
  on_201_completion_leave: '201 Completion Leave',
  on_training_leave:       'Training Leave',
  on_emergency_leave:      'Emergency Leave',
  on_sick_leave:           'Sick Leave',
  under_investigation:     'Under Investigation',
  suspended:               'Suspension',
  awol_confirmed:          'AWOL (Verified)',
  awol_unverified:         'AWOL (Unverified)',
  awol_notice_sent:        'AWOL (Notice Sent)',
  awol_permanent:          'AWOL (Permanent)',
  on_duty_borrowed:        'On Duty - Borrowed',
  backout:                 'Back Out',
  resigned:                'Resignation',
  deceased:                'Deceased',
  dismissed:               'Dismissal',
  request_back_to_duty:    'Request Back to Duty',
}

// ---------------------------------------------------------------------------
// Terminal movement types — used by the calendar tab to default-off these
// types (guards in these states aren't on an active posting).
// ---------------------------------------------------------------------------

export const TERMINAL_MOVEMENT_TYPES = [
  'dismissed',
  'resigned',
  'backout',
  'deceased',
] as const

// ---------------------------------------------------------------------------
// Exit sub-reason taxonomy — the layer under the coarse terminal reason
// (resigned/dismissed/backout/awol_permanent), captured on the filing form
// and fed to the Experience page's Lost-by-reason analytics. Keys must stay
// in lockstep with the guard_movement_reports_exit_sub_reason_check CHECK
// (migration 20260812190000_movement_exit_sub_reason.sql) — this file is the
// TS source of truth, the CHECK is its DB twin.
// ---------------------------------------------------------------------------

export const EXIT_SUB_REASONS = [
  'pay', 'distance', 'family_personal', 'health', 'another_job',
  'abroad', 'schooling', 'post_assignment', 'client_conflict',
  'attendance', 'performance', 'misconduct', 'client_request',
  'requirements', 'other',
] as const

export type ExitSubReason = (typeof EXIT_SUB_REASONS)[number]

export const EXIT_SUB_REASON_LABEL: Record<string, string> = {
  pay:             'Pay / benefits',
  distance:        'Distance / relocation',
  family_personal: 'Family / personal',
  health:          'Health / medical',
  another_job:     'Found another job',
  abroad:          'Went abroad',
  schooling:       'Studies / schooling',
  post_assignment: 'Post / schedule assignment',
  client_conflict: 'Conflict at post',
  attendance:      'Attendance / tardiness',
  performance:     'Performance',
  misconduct:      'Misconduct / policy violation',
  client_request:  'Client-requested removal',
  requirements:    'Expired / failed requirements',
  other:           'Other',
}

export function exitSubReasonLabel(value: string): string {
  return EXIT_SUB_REASON_LABEL[value] ?? value
}

/** Movement types that may carry an exit sub-reason (matches the DB CHECK).
 *  Deceased is deliberately excluded — there is no sub-reason to record.
 *  awol_confirmed is NOT terminal: the reason a guard gives usually surfaces
 *  at confirmation ("texted he found another job"), so it's captured there
 *  and carried onto the auto-filed awol_permanent movement by the
 *  AWOL-notices batch approval — only THAT one reaches the episode. */
export const EXIT_SUB_REASON_MOVEMENT_TYPES: ReadonlySet<string> = new Set([
  'resigned', 'dismissed', 'backout', 'awol_permanent', 'awol_confirmed',
])

/** Subset whose FILING forms capture the sub-reason. awol_permanent is
 *  auto-filed by the AWOL-notices escalation (no human form), so it only
 *  ever gets a sub-reason via the post-file edit on the detail page. */
export const EXIT_SUB_REASON_FILING_TYPES: ReadonlySet<string> = new Set([
  'resigned', 'dismissed', 'backout',
])

/** Select-optgroup layout shared by the filing form and the detail-page
 *  editor. Grouping is a UI hint only — any value is valid on any of the
 *  four types (a dismissal triggered by a pay dispute is real data). */
export const EXIT_SUB_REASON_GROUPS: ReadonlyArray<{ label: string; keys: readonly ExitSubReason[] }> = [
  {
    label: 'Guard-side (voluntary)',
    keys: ['pay', 'distance', 'family_personal', 'health', 'another_job', 'abroad', 'schooling', 'post_assignment', 'client_conflict'],
  },
  {
    label: 'Company-side (disciplinary)',
    keys: ['attendance', 'performance', 'misconduct', 'client_request', 'requirements'],
  },
  { label: 'Other', keys: ['other'] },
]

// Movement-type / employee-status pill colours now live in the shared soft-pill
// map `lib/status-pill-colors.ts` (rendered by EmployeeStatusPill). The old
// saturated MOVEMENT_COLOR map was removed in the status-pill unification.

/**
 * Status filter options for the guard movement queue status dropdown.
 * Each entry has the review_status value, human label, and Tailwind color
 * classes for the pill/chip.
 */
export const STATUS_OPTS: ReadonlyArray<{
  value: string
  label: string
  cls: string
}> = [
  { value: 'pending',      label: 'Pending',       cls: 'bg-amber-100 text-amber-800' },
  { value: 'acknowledged', label: 'Acknowledged',   cls: 'bg-green-100 text-green-800' },
  { value: 'flagged',      label: 'Flagged',        cls: 'bg-red-100 text-red-800' },
  { value: 'cancelled',    label: 'Cancelled',      cls: 'bg-gray-100 text-gray-800' },
]

/**
 * Movement types that get a system-generated printable order.
 * The print page at /[id]/print supports all three (different titles per
 * type — "Assignment Order" / "Interview Order" / "OJT Order"); UI gates
 * across the codebase should use this set to stay in sync.
 */
export const PRINTABLE_MOVEMENT_TYPES: ReadonlySet<string> = new Set([
  'assignment_order',
  'for_interview',
  'for_ojt',
])

// Short labels used inside the "From X" suffix when a leave-type movement
// has gone past its expected_return and the guard is functionally AWOL
// Unverified. Mirrors the LEAVE_SHORT_LABELS in
// app/dashboard/supervisors-portal/roster/constants.ts so admin and
// supervisor surfaces use the same wording.
const LEAVE_SHORT_LABELS: Record<string, string> = {
  on_sick_leave:           'Sick Leave',
  on_emergency_leave:      'Emergency Leave',
  on_vacation_leave:       'Vacation Leave',
  on_maternity_leave:      'Maternity Leave',
  on_paternity_leave:      'Paternity Leave',
  on_201_completion_leave: '201 Completion Leave',
  on_training_leave:       'Training Leave',
  on_educational_leave:    'Educational Leave',
}

// Bespoke labels for non-leave overdue types — same convention as the
// supervisor portal. "Overdue Investigation Return" / "Overdue Borrowed
// Return" read better than "AWOL Unverified – From Under Investigation"
// for the rare non-leave cases that flow through v_overdue_movements.
const OVERDUE_SPECIAL_LABELS: Record<string, string> = {
  under_investigation: 'Overdue Investigation Return',
  on_duty_borrowed:    'Overdue Borrowed Return',
}

/**
 * Compound label rendered on the admin tracker chip when a guard's latest
 * acknowledged leave-type movement has passed its expected_return — i.e.,
 * the guard is in `v_overdue_movements` and is functionally AWOL Unverified.
 *
 * Returns "AWOL Unverified – From Vacation Leave" for true leaves and a
 * bespoke label for UI / borrowed overdues. Mirrors the supervisor
 * portal's `formatEffectiveStatus` so both surfaces stay in sync.
 *
 * Falls back to the plain `MOVEMENT_LABEL[movementType]` when the source
 * isn't a recognized leave/special — defensive default so the chip never
 * renders an empty string.
 */
export function formatMovementAsAwolUnverified(movementType: string): string {
  const special = OVERDUE_SPECIAL_LABELS[movementType]
  if (special) return special
  const src = LEAVE_SHORT_LABELS[movementType] ?? MOVEMENT_LABEL[movementType] ?? movementType
  return `AWOL Unverified – From ${src}`
}
