// The five StatusChip tones for every employee-status / movement-type / guard-request key that
// EmployeeStatusPill renders. This is the ONE colour source for a status: the badge, the colour
// dots and the swatches (movement timeline, calendar, type chips, pickers) all read it, so one
// status never shows two colours on one screen. Explicit per key (a test checks every status key
// is listed), so a new status never silently renders grey: add it here.
import type { StatusTone } from '@/components/ui/status-chip'

export const EMPLOYEE_STATUS_TONE: Record<string, StatusTone> = {
  // success: working / assigned
  on_duty: 'success',
  issued_assignment_order: 'success',
  assignment_order: 'success',
  borrowed: 'success',
  on_duty_borrowed: 'success',

  // info: onboarding, leaves and scheduled changes
  new_guard: 'info',
  for_interview: 'info',
  for_ojt: 'info',
  on_sick_leave: 'info',
  on_emergency_leave: 'info',
  on_vacation_leave: 'info',
  on_maternity_leave: 'info',
  on_paternity_leave: 'info',
  on_201_completion_leave: 'info',
  on_training_leave: 'info',
  on_educational_leave: 'info',
  vacation_leave: 'info',
  swap_day_off: 'info',
  consecutive_day_off: 'info',
  transfer: 'info',

  // warning: holds and discipline short of AWOL confirmed
  request_back_to_duty: 'warning',
  reserve: 'warning',
  quarantine: 'warning',
  on_lockdown: 'warning',
  lockdown: 'warning',
  awol_unverified: 'warning',
  under_investigation: 'warning',
  suspended: 'warning',

  // danger: the AWOL ladder
  awol_confirmed: 'danger',
  awol_notice_sent: 'danger',
  awol_permanent: 'danger',

  // neutral: unposted, exits, head office
  floating: 'neutral',
  no_transportation: 'neutral',
  backout: 'neutral',
  back_out: 'neutral',
  resigned: 'neutral',
  resignation: 'neutral',
  dismissed: 'neutral',
  dismissal: 'neutral',
  deceased: 'neutral',
  office_staff: 'neutral',
}

/** Chip tone for a status / movement / request key. Unknown or empty keys are neutral. */
export function employeeStatusTone(key: string | null | undefined): StatusTone {
  if (!key) return 'neutral'
  return EMPLOYEE_STATUS_TONE[key] ?? 'neutral'
}

// Solid fill for a dot or swatch in each tone, from the same colour tokens the chip tones use.
// Full class literals so Tailwind generates them.
export const STATUS_TONE_DOT_CLASS: Record<StatusTone, string> = {
  success: 'bg-success-solid',
  warning: 'bg-warning-icon',
  danger: 'bg-danger-fg',
  info: 'bg-info-fg',
  neutral: 'bg-muted-foreground',
}

/** `bg-*` class for a colour dot / swatch of a status / movement / request key: its tone's solid fill. */
export function employeeStatusDotClass(key: string | null | undefined): string {
  return STATUS_TONE_DOT_CLASS[employeeStatusTone(key)]
}
