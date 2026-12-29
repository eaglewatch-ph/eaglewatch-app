import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'

// Note: the old saturated STATUS_COLORS map lived here. Employee/movement status
// colours now come from the tone map in `lib/employee-status-tone.ts`
// (rendered by `components/status/EmployeeStatusPill.tsx`). Labels still live below.

const STATUS_DISPLAY_OVERRIDES: Record<string, string> = {
  on_sick_leave:      'Sick Leave',
  on_emergency_leave: 'Emergency Leave',
  on_vacation_leave:  'Vacation Leave',
  awol_notice_sent:   'AWOL (Notice Sent)',
  awol_unverified:    'AWOL (Unverified)',
  awol_confirmed:     'AWOL (Confirmed)',
  awol_permanent:     'AWOL (Permanent)',
  for_ojt:            'OJT',
  // DB-canonical "out" keys — render the friendlier MOVEMENT_LABEL spelling.
  backout:            'Back Out',
  resigned:           'Resignation',
  dismissed:          'Dismissal',
}

function toTitleCase(s: string): string {
  return s
    .replace(/_/g, ' ')
    .split(' ')
    .map((w) => w.length === 0 ? '' : w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
}

export function formatStatus(s: string) {
  return STATUS_DISPLAY_OVERRIDES[s] ?? toTitleCase(s)
}

// Short labels used inside the "From X" suffix when AWOL Unverified is
// derived from an overdue leave-type movement. Keep the wording compact
// because the full pill reads "AWOL Unverified – From Sick Leave" etc.
//
// `under_investigation` and `on_duty_borrowed` are intentionally absent —
// their overdue cases get bespoke labels via the override map below
// (calling an overdue UI return "AWOL Unverified – From Under Investigation"
// reads strangely; same for a guard who never returned from being borrowed).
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

// Bespoke labels for non-leave source types that also flow through
// v_overdue_movements. Keeps the label readable per ops review.
const OVERDUE_SPECIAL_LABELS: Record<string, string> = {
  under_investigation: 'Overdue Investigation Return',
  on_duty_borrowed:    'Overdue Borrowed Return',
}

// formatEffectiveStatus — renders the displayed status label, optionally
// annotated with the source leave type when the guard is currently
// AWOL Unverified because an earlier leave-type movement has gone past its
// expected_return. Returns "AWOL Unverified – From Sick Leave" for true
// leaves and a bespoke label for UI / borrowed overdues. Falls back to
// plain formatStatus when no source is provided.
export function formatEffectiveStatus(s: string, sourceMovementType?: string | null): string {
  if (s === 'awol_unverified' && sourceMovementType) {
    const special = OVERDUE_SPECIAL_LABELS[sourceMovementType]
    if (special) return special
    const src = LEAVE_SHORT_LABELS[sourceMovementType] ?? formatStatus(sourceMovementType)
    return `AWOL Unverified – From ${src}`
  }
  return formatStatus(s)
}

export const NEW_GUARD_SET = new Set(['new_guard'])
export const FOR_INTERVIEW_SET = new Set(['for_interview'])
export const FOR_OJT_SET = new Set(['for_ojt'])
// listing groups only — on-duty COUNTS use lib/staffing/on-duty.ts (D3)
export const ON_DUTY_SET = new Set([
  'on_duty','issued_assignment_order','assignment_order',
  'borrowed',
])

// OUT_TEMP_SET — "Out Guards" section. Guards who are not at their post
// right now but are still part of the active workforce: they're expected
// back, or under a process (discipline / leave) that may resolve.
//
// The first 13 are the canonical out-guard statuses shared with the admin
// Out-Guards tracker via EMPLOYEE_OUT_GUARD_TRACKER_STATUSES (the 8 leave types
// + suspension + under_investigation + the 3 non-terminal AWOL states incl.
// awol_notice_sent — a guard with a notice served stays in headcount until the
// process escalates them to awol_permanent). Sourcing the set from the shared
// constant keeps the supervisor roster and the admin tracker from drifting.
//
// PLUS five roster-only miscellaneous non-working bench states (canonical
// 4-tier model tier III-C) that the admin tracker deliberately excludes but the
// roster still surfaces as Out (the guard exists but isn't manning a post).
export const OUT_TEMP_SET = new Set<string>([
  ...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES,
  'reserve','floating','quarantine','on_lockdown','no_transportation',
])

// OUT_PERMANENT_SET — "Permanent Out Guards" section. Truly terminal —
// no longer part of the active workforce.
export const OUT_PERMANENT_SET = new Set([
  'deceased','awol_permanent',
  'backout','resigned','dismissed',
])

// Roster-specific label for a non-canonical state (guard lent to another detachment).
const ROSTER_EXTRA_LABELS: Record<string, string> = {
  borrowed: 'Borrowed by Other Detachment',
  on_duty_borrowed: 'On Duty - Borrowed',
  // Virtual menu items wired to the Guard Requests workflow (Task 14).
  // These don't change employee.status directly — they create a row in
  // `guard_requests` that flows through the admin approval queue.
  request_vacation_leave:        'Request Vacation Leave',
  request_swap_day_off:          'Request Swap Day-off',
  request_consecutive_day_off:   'Request Consecutive Day-off',
  request_transfer:              'Request Transfer Detachment',
  // Extension flow — surfaced from the On Leave menu for guards already on
  // approved VL. Pre-fills a new VL request with `start = previous.end + 1`.
  // Produces a fresh `guard_requests` row (no FK to parent); the form just
  // primes the dates + shows a "continuing from …" banner.
  extend_vacation_leave:         'Extend Vacation Leave',
}

// Virtual movement keys used only inside the supervisor roster picker.
// They short-circuit the normal movement modal and open a request form
// instead.
export const REQUEST_VIRTUAL_KEYS = new Set<string>([
  'request_vacation_leave',
  'request_swap_day_off',
  'request_consecutive_day_off',
  'request_transfer',
  'extend_vacation_leave',
])

function labelFor(value: string): string {
  return MOVEMENT_LABEL[value] ?? ROSTER_EXTRA_LABELS[value] ?? value
}

// Explicit ordered lists per section. Keys match canonical MOVEMENT_LABEL,
// except for the `request_*` virtual keys (see REQUEST_VIRTUAL_KEYS above).
const ONDUTY_ORDER: string[] = [
  'assignment_order',
  // Supervisor-only request workflow (admins keep the direct status changes).
  'request_vacation_leave',
  'request_swap_day_off',
  'request_consecutive_day_off',
  'request_transfer',
  'on_educational_leave',
  'on_vacation_leave',
  'on_paternity_leave',
  'on_maternity_leave',
  'on_201_completion_leave',
  'on_training_leave',
  'on_emergency_leave',
  'on_sick_leave',
  'under_investigation',
  'suspended',
  'awol_confirmed',
  'on_duty_borrowed',
]
const ONLEAVE_ORDER: string[] = [
  'request_back_to_duty',
  'extend_vacation_leave',
  'assignment_order',
  'on_educational_leave',
  'on_vacation_leave',
  'on_paternity_leave',
  'on_maternity_leave',
  'on_201_completion_leave',
  'on_training_leave',
  'on_emergency_leave',
  'on_sick_leave',
  'under_investigation',
  'suspended',
  'awol_confirmed',
]
const OUT_ORDER: string[] = [
  'request_back_to_duty',
  'assignment_order',
  'under_investigation',
  'suspended',
  'awol_confirmed',
  'backout',
  'resigned',
  'deceased',
  'dismissed',
]

// Supervisors cannot make admin-only status changes. Only admin issues an
// assignment order; supervisors request back-to-duty, admin does not.
// `on_vacation_leave` is hidden from supervisors because they now go
// through the Request Vacation Leave workflow (Task 14).
const SUPERVISOR_HIDDEN = new Set(['resigned','dismissed','deceased','suspended','assignment_order','on_vacation_leave'])
// Admins don't see the supervisor-only request-workflow virtual items,
// nor the legacy back-to-duty button (admins acknowledge requests instead
// of filing them).
const ADMIN_HIDDEN = new Set([
  'request_back_to_duty',
  'request_vacation_leave',
  'request_swap_day_off',
  'request_consecutive_day_off',
  'request_transfer',
  'extend_vacation_leave',
])

export function optionsFor(section: 'on_duty' | 'on_leave' | 'out', isAdmin: boolean) {
  const order =
    section === 'on_duty'  ? ONDUTY_ORDER :
    section === 'on_leave' ? ONLEAVE_ORDER :
                             OUT_ORDER
  return order
    .filter((v) => isAdmin ? !ADMIN_HIDDEN.has(v) : !SUPERVISOR_HIDDEN.has(v))
    .map((v) => ({ value: v, label: labelFor(v) }))
}

// Statuses for which a 3rd-day call-log is required.
// Per ops policy: SL, EL, Paternity, Maternity only.
export const THIRD_DAY_UPDATE_STATUSES = new Set([
  'on_sick_leave',
  'on_emergency_leave',
  'on_paternity_leave',
  'on_maternity_leave',
])

export const STATUS_TO_LEAVE_TYPE: Record<string, string> = {
  on_sick_leave:      'sick',
  on_emergency_leave: 'emergency',
  on_paternity_leave: 'paternity',
  on_maternity_leave: 'maternity',
}

export const POSITION_OPTIONS = ['Guard', 'CCTV', 'Lobby']

// Shared widths so columns align across all 3 tables (combined with
// `table-fixed` on each <table>, these are the actual rendered widths).
export const COL_NUM       = 'w-10'
export const COL_CODE      = 'w-28'
// Holds "AWOL (Notice Sent)" on one line (48px rows).
export const COL_STAT      = 'w-48'
export const COL_NAME      = 'w-64'
export const COL_POS       = 'w-32'
export const COL_DETACH    = 'w-40'
export const COL_CONTACT   = 'w-44'
export const COL_CITY      = 'w-32'
export const COL_HEIGHT    = 'w-20'
export const COL_AGE       = 'w-16'
export const COL_EDUCATION = 'w-48'
export const COL_DATE      = 'w-28'
// Wide enough for the arrival pill and "Record Arrival" on one line (48px rows).
export const COL_SOUNDOFF  = 'w-64'
export const COL_PERIOD    = 'w-52'
export const COL_REASON    = 'w-48'
export const COL_REMARKS   = 'w-56'
export const COL_3RD_DAY   = 'w-36'
export const COL_DAYS_DUE  = 'w-28'
// Trailing "Action" column — inline quick-file buttons (File movement / File
// request). On-Duty rows carry three compact buttons, on ONE line.
export const COL_ACTION    = 'w-[16.5rem]'

// Service Record columns (PR1 + PR3).
export const COL_EW_TENURE  = 'w-44'
export const COL_DET_TENURE = 'w-44'
export const COL_OFFENSES   = 'w-28'

// Expired 201 Files column (third toggleable group, after Service Record).
// w-64, not w-56: the Chest PA cohort roughly doubles how many red doc lines a
// row can carry, and the lines ("Chest PA — Apr 1, 2026 · 126d overdue") were
// already wrapping to three lines at w-56.
export const COL_DOC201_EXPIRED = 'w-64'

// Label shown in the Manpower Matrix IDOF source chips for a permanent line that belongs to a pool member
// outside the viewer's scope (spec §8: its numbers pool in, its identifiers stay hidden).
export const POOLED_IDOF_SOURCE_LABEL = 'pooled sub-detachment'
