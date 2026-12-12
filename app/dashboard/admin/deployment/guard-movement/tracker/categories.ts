// Out Guards tab buckets, driven by the movement_type of each guard's latest
// acknowledged movement report. Each guard appears in the bucket that
// matches their most recent approved movement. Movement types not listed
// here (deployment, onboarding, exits) are excluded — they live elsewhere.
//
// Bucketing logic lives in ./bucket.ts (pure `bucketOutGuards`); these
// constants are the membership sets it keys on.

export const ON_LEAVE_MOVEMENTS = [
  'on_sick_leave',
  'on_emergency_leave',
  'on_vacation_leave',
  'on_educational_leave',
  'on_paternity_leave',
  'on_maternity_leave',
  'on_201_completion_leave',
  'on_training_leave',
  // 'on_duty_borrowed' removed — borrowed guards are managed in the Borrowed
  // tab (Spec B), not conflated with leave in the Out-Guards tracker.
  // 'suspended' removed — suspension is disciplinary; moved to DISCIPLINE_MOVEMENTS.
] as const   // 8 leave types only

// Filed / confirmed disciplinary states + the return-to-duty worklist. These
// are explicit movements an admin or supervisor recorded — distinct from the
// derived "overdue" suspicion state below. `approved_back_to_duty` is a
// review_status (not a movement_type) and is folded into this bucket in
// bucket.ts. `awol_notice_sent` split into its own AWOL_NOTICE_SENT_MOVEMENTS
// bucket (violet). `suspended` moved in (disciplinary, not leave).
export const DISCIPLINE_MOVEMENTS = [
  'under_investigation',
  'awol_confirmed',
  'request_back_to_duty',
  'suspended',
] as const

// The Overdue · AWOL Unverified bucket is driven primarily by the derived
// overdue cohort (a guard whose latest leave passed its expected_return with
// no closing movement — see v_overdue_movements / tracker/page.tsx). The only
// explicit movement_type that maps here is `awol_unverified` itself (≈6
// historical seeded rows + any future automated path); it's listed so those
// rows are fetched by the page query and bucketed as Overdue rather than
// Discipline.
export const OVERDUE_MOVEMENTS = [
  'awol_unverified',
] as const

// Its own violet bucket — split from Discipline so the distinct AWOL-notice
// cohort is visually separated and can be actioned (deep-links to AWOL Notices).
export const AWOL_NOTICE_SENT_MOVEMENTS = ['awol_notice_sent'] as const
export const AWOL_NOTICE_SENT_SET = new Set<string>(AWOL_NOTICE_SENT_MOVEMENTS)

export const ALL_TRACKER_MOVEMENTS = [
  ...ON_LEAVE_MOVEMENTS,
  ...DISCIPLINE_MOVEMENTS,
  ...OVERDUE_MOVEMENTS,
  ...AWOL_NOTICE_SENT_MOVEMENTS,
] as const

export const ON_LEAVE_SET   = new Set<string>(ON_LEAVE_MOVEMENTS)
export const DISCIPLINE_SET = new Set<string>(DISCIPLINE_MOVEMENTS)
