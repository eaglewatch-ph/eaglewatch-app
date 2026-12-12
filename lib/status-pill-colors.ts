// Single source of truth for the soft employee-status / movement-type pill
// colours used across the whole app (Employee Masterlist, Supervisor Portal
// roster, Guard Movement & Guard Request chips, employee profile, SA/supervisor
// rosters). One map, one look — colours can never drift between surfaces.
//
// Rendered by `components/status/EmployeeStatusPill.tsx`. Do NOT hand-roll pill
// markup or per-status colour switches in a consumer — import the component.
//
// Keyed by `string` (not `EmployeeStatus`) because the same colours serve both
// employee-status keys (on_duty, on_sick_leave, …) and movement-type keys /
// aliases (back_out, resignation, dismissal, assignment_order, borrowed) so a
// single map covers the masterlist pill AND the movement chip.
//
// NOT covered here (intentionally): the workflow review-status pills
// (pending / acknowledged / approved / flagged / cancelled) — those are a
// different axis and keep their own map in `components/admin/queue-page/tokens.ts`.

export type PillColors = { bg: string; dot: string; text: string }

// Tailwind classes are written as full literals so v4 auto-content-detection
// generates them. `dot` is a `bg-*` class applied to the dot <span>.
export const EMPLOYEE_STATUS_PILL: Record<string, PillColors> = {
  // ── onboarding → active: warm-to-cool gradient ──────────────────────────
  new_guard:                { bg: 'bg-yellow-100', dot: 'bg-yellow-500', text: 'text-yellow-800' },
  for_interview:            { bg: 'bg-lime-100',   dot: 'bg-lime-500',   text: 'text-lime-800' },
  for_ojt:                  { bg: 'bg-teal-100',   dot: 'bg-teal-500',   text: 'text-teal-800' },
  on_duty:                  { bg: 'bg-green-100',  dot: 'bg-green-500',  text: 'text-green-800' },
  issued_assignment_order:  { bg: 'bg-green-100',  dot: 'bg-green-700',  text: 'text-green-800' },
  assignment_order:         { bg: 'bg-green-100',  dot: 'bg-green-700',  text: 'text-green-800' },
  request_back_to_duty:     { bg: 'bg-amber-100',  dot: 'bg-amber-600',  text: 'text-amber-800' },
  reserve:                  { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },

  // ── planned / development leaves — cyan→blue ────────────────────────────
  on_educational_leave:     { bg: 'bg-cyan-50',    dot: 'bg-cyan-400',   text: 'text-cyan-800' },
  on_vacation_leave:        { bg: 'bg-cyan-100',   dot: 'bg-cyan-500',   text: 'text-cyan-800' },
  on_paternity_leave:       { bg: 'bg-cyan-100',   dot: 'bg-cyan-500',   text: 'text-cyan-800' },
  on_maternity_leave:       { bg: 'bg-cyan-100',   dot: 'bg-cyan-600',   text: 'text-cyan-900' },
  on_201_completion_leave:  { bg: 'bg-sky-100',    dot: 'bg-sky-500',    text: 'text-sky-800' },
  on_training_leave:        { bg: 'bg-blue-100',   dot: 'bg-blue-600',   text: 'text-blue-800' },

  // ── urgent leaves — purple ──────────────────────────────────────────────
  on_emergency_leave:       { bg: 'bg-purple-100', dot: 'bg-purple-400', text: 'text-purple-800' },
  on_sick_leave:            { bg: 'bg-purple-100', dot: 'bg-purple-600', text: 'text-purple-800' },

  // ── discipline — pink / rose / red (darker = more severe) ───────────────
  under_investigation:      { bg: 'bg-pink-100',   dot: 'bg-pink-500',   text: 'text-pink-800' },
  suspended:                { bg: 'bg-rose-100',   dot: 'bg-rose-500',   text: 'text-rose-800' },
  awol_unverified:          { bg: 'bg-orange-50',  dot: 'bg-orange-400', text: 'text-orange-700' },
  awol_confirmed:           { bg: 'bg-red-100',    dot: 'bg-red-500',    text: 'text-red-800' },
  awol_notice_sent:         { bg: 'bg-red-100',    dot: 'bg-red-600',    text: 'text-red-800' },
  awol_permanent:           { bg: 'bg-red-100',    dot: 'bg-red-700',    text: 'text-red-900' },

  // ── logistical holds ────────────────────────────────────────────────────
  floating:                 { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },
  quarantine:               { bg: 'bg-amber-100',  dot: 'bg-amber-500',  text: 'text-amber-800' },
  on_lockdown:              { bg: 'bg-amber-100',  dot: 'bg-amber-600',  text: 'text-amber-800' },
  lockdown:                 { bg: 'bg-amber-100',  dot: 'bg-amber-600',  text: 'text-amber-800' },
  no_transportation:        { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },
  on_duty_borrowed:         { bg: 'bg-emerald-100', dot: 'bg-emerald-600', text: 'text-emerald-800' },
  borrowed:                 { bg: 'bg-emerald-100', dot: 'bg-emerald-600', text: 'text-emerald-800' },

  // ── guard-request types (a separate taxonomy from employee status, but they
  //    render through the same pill on the Guard Request queue) ─────────────
  vacation_leave:           { bg: 'bg-cyan-100',   dot: 'bg-cyan-500',   text: 'text-cyan-800' },
  swap_day_off:             { bg: 'bg-amber-100',  dot: 'bg-amber-500',  text: 'text-amber-800' },
  consecutive_day_off:      { bg: 'bg-amber-100',  dot: 'bg-amber-600',  text: 'text-amber-800' },
  transfer:                 { bg: 'bg-indigo-100', dot: 'bg-indigo-500', text: 'text-indigo-800' },

  // ── exits — gray (darker = more terminal). Movement-key aliases included. ─
  backout:                  { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },
  back_out:                 { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },
  resigned:                 { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },
  resignation:              { bg: 'bg-gray-100',   dot: 'bg-gray-400',   text: 'text-gray-600' },
  dismissed:                { bg: 'bg-gray-100',   dot: 'bg-gray-700',   text: 'text-gray-700' },
  dismissal:                { bg: 'bg-gray-100',   dot: 'bg-gray-700',   text: 'text-gray-700' },
  deceased:                 { bg: 'bg-gray-200',   dot: 'bg-gray-900',   text: 'text-gray-800' },
  // Head office. Not a workforce state at all — it is the other cohort (see
  // EMPLOYEE_COHORTS), so it takes a colour outside the operational ramp
  // rather than reading as a stage a guard could be in.
  office_staff:             { bg: 'bg-indigo-100', dot: 'bg-indigo-500', text: 'text-indigo-800' },
}

const FALLBACK: PillColors = { bg: 'bg-gray-100', dot: 'bg-gray-400', text: 'text-gray-700' }

/** Soft-pill colour set for an employee-status or movement-type key. Never
 *  throws — unknown keys fall back to a neutral gray. */
export function statusPillColors(key: string | null | undefined): PillColors {
  if (!key) return FALLBACK
  return EMPLOYEE_STATUS_PILL[key] ?? FALLBACK
}

// Optional hover tooltips for the pill. Only the non-obvious statuses get one —
// chiefly the AWOL severity ladder and the two discipline holds — so a tooltip
// adds information rather than just echoing the label. Keys without an entry
// render no `title`. Aliases share the canonical definition.
const STATUS_DEFINITIONS: Record<string, string> = {
  // onboarding → active
  new_guard:                'Newly hired — not yet posted.',
  for_interview:            'In hiring — scheduled for interview.',
  for_ojt:                  'In hiring — on on-the-job training.',
  issued_assignment_order:  'Assignment Order issued — about to be posted.',
  assignment_order:         'Assignment Order issued — about to be posted.',
  request_back_to_duty:     'Return requested — awaiting the Assignment Order before going on duty.',
  reserve:                  'On standby — not currently assigned to a post.',
  // holds
  floating:                 'Temporarily unposted, available for assignment.',
  quarantine:               'On health quarantine.',
  on_lockdown:              'Held under a site/area lockdown.',
  lockdown:                 'Held under a site/area lockdown.',
  no_transportation:        'Unable to report — no transportation.',
  on_duty_borrowed:         'On loan to another detachment — on duty there.',
  borrowed:                 'On loan to another detachment — on duty there.',
  // discipline (severity escalates)
  under_investigation:      'Under administrative investigation; still part of the workforce.',
  suspended:                'Suspended from duty as a disciplinary action.',
  awol_unverified:          'Absent without leave — not yet verified (first noticed).',
  awol_confirmed:           'AWOL verified by the detachment.',
  awol_notice_sent:         'AWOL — formal return-to-work / termination notice served.',
  awol_permanent:           'AWOL — permanently separated. Terminal state.',
  // exits
  backout:                  'Backed out before starting. Terminal state.',
  back_out:                 'Backed out before starting. Terminal state.',
  resigned:                 'Resigned. Terminal state.',
  resignation:              'Resigned. Terminal state.',
  dismissed:                'Dismissed for cause. Terminal state.',
  dismissal:                'Dismissed for cause. Terminal state.',
  deceased:                 'Deceased. Terminal state.',
  office_staff:             'Head-office staff — not part of the guard workforce.',
  // guard-request types
  vacation_leave:           'Vacation leave request.',
  swap_day_off:             'Swap day-off request.',
  consecutive_day_off:      'Consecutive day-off request.',
  transfer:                 'Transfer-detachment request.',
}

/** Optional one-line definition for a status/movement/request key, for use as a
 *  pill tooltip. Returns undefined for self-explanatory keys (no tooltip). */
export function statusPillDefinition(key: string | null | undefined): string | undefined {
  if (!key) return undefined
  return STATUS_DEFINITIONS[key]
}
