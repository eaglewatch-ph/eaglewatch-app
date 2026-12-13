// Hover-tooltip definitions for the employee-status / movement-type pill
// (`components/status/EmployeeStatusPill.tsx`). Colours are NOT here: every
// colour comes from the tone map in `lib/employee-status-tone.ts`.
//
// Only the non-obvious statuses get one —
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
