// Types of the 7th-day duty feature. They model what the seven_day_* read functions return (supabase/migrations/20270221100400_seven_day_duty_reads.sql):
// a page of streak groups (one per guard + streak start), each with its days, every day with its live AND superseded links, plus the open advance requests and counts.
// Dates are 'YYYY-MM-DD' strings, timestamps are ISO strings. The loaders (load.ts) add the display names the database does not return
// (`detachment_name`, `submitted_by_name`, `decided_by_name`); each is null when the name could not be read.
import type { ReasonPreset } from './presets'

export type { ReasonPreset } from './presets'
export { REASON_PRESET_LABELS } from './presets'

export type SevenDayClientKind = 'mcdonalds' | 'planet-sports'

export type SevenDayStatus = 'pending_sa' | 'for_approval' | 'returned' | 'approved' | 'rejected' | 'void'
export type SevenDayAdvanceStatus = 'for_approval' | 'returned' | 'approved' | 'rejected' | 'expired' | 'used'

export const SEVEN_DAY_STATUS_LABELS: Record<SevenDayStatus, string> = {
  pending_sa: 'Pending SA',
  for_approval: 'For approval',
  returned: 'Returned',
  approved: 'Approved',
  rejected: 'Rejected',
  void: 'Void',
}

/** What an approver can do to days that are for approval; `reopen` takes approved / rejected days back to for approval (a note is required). */
export type SevenDayOutcome = 'approved' | 'returned' | 'rejected' | 'reopen'
/** An advance request is approved, returned or rejected (no reopen). */
export type SevenDayAdvanceOutcome = 'approved' | 'returned' | 'rejected'
/** The outcome stored on a decision row ('reopen' is stored as 'reopened'). */
export type SevenDayDecisionOutcome = 'approved' | 'returned' | 'rejected' | 'reopened'

export type SevenDaySubmission = {
  id: string
  reason_preset: ReasonPreset
  reason_text: string
  /** "Did you ask for a reliever?", only with no_reliever. Null = not asked in the form. Absent until the migration is live. */
  reliever_asked?: boolean | null
  submitted_by_login: string
  submitted_by_employee: string | null
  /** The database's own rule: the viewer is the person who filed this, by any of their logins. Absent until the migration is live. */
  viewer_is_submitter?: boolean
  /** An admin filed it for the SA. */
  on_behalf: boolean
  created_at: string
  /** Added by the loader. */
  submitted_by_name: string | null
}

export type SevenDayDecision = {
  id: string
  submission_id: string
  outcome: SevenDayDecisionOutcome
  note: string | null
  decided_by_login: string
  decided_by_employee: string | null
  /** The database's own rule: the viewer is the person who made this decision, by any of their logins. Absent until the migration is live. */
  viewer_is_decider?: boolean
  created_at: string
  /** Added by the loader. */
  decided_by_name: string | null
}

/** One link between a day and a submission, with the evidence snapshot taken when it was made. `live` = not superseded. */
export type SevenDayLink = {
  id: string
  submission_id: string
  decision_id: string | null
  work_date: string
  detachment_id_snapshot: string
  detachment_name_snapshot: string
  client_kind_snapshot: SevenDayClientKind
  day_number_snapshot: number
  streak_start_snapshot: string
  shift_snapshot: string | null
  linked_at: string
  superseded_at: string | null
  superseded_reason: 'voided' | 'site_changed' | 'resubmitted' | 'restored' | 'reopened' | null
  live: boolean
  submission: SevenDaySubmission | null
  decision: SevenDayDecision | null
}

export type SevenDayDay = {
  id: string
  work_date: string
  detachment_id: string
  /** Added by the loader. */
  detachment_name: string | null
  client_kind: SevenDayClientKind
  shift: string | null
  day_number: number
  status: SevenDayStatus
  /** The optimistic-concurrency version a write must send back. */
  version: number
  pending_since: string | null
  /** Pending SA or returned for more than 48 hours. */
  overdue: boolean
  /** Derived from the day's current decision (the for-discipline chip). */
  rejected: boolean
  /** Set while the source day is missing from the streak data and the day waits out its void clock. */
  missing_since: string | null
  current_submission: SevenDaySubmission | null
  current_decision: SevenDayDecision | null
  /** Live and superseded links, oldest first. */
  links: SevenDayLink[]
}

export type SevenDayGroup = {
  guard_id: string
  guard_full_name: string | null
  guard_last_name: string | null
  guard_first_name: string | null
  guard_code: string | null
  streak_start: string
  /** The stored flag: a rest day was filed before the streak. */
  streak_bounded: boolean
  /** Attached by the loaders from the live streak view: true only when its start evidence is `unknown`. Read it through startUncertain(). */
  start_uncertain?: boolean
  client_kind: SevenDayClientKind
  first_work_date: string
  last_work_date: string
  day_count: number
  /** Distinct non-void streaks of the guard with a day in the current PHT month (3 or more = repeat). */
  repeat_this_month: number
  days: SevenDayDay[]
}

export type SevenDayAdvance = {
  id: string
  guard_id: string
  guard_full_name: string | null
  guard_code: string | null
  expected_date: string
  expected_streak_start: string
  detachment_id: string
  client_kind: SevenDayClientKind
  status: SevenDayAdvanceStatus
  version: number
  created_at: string
  current_submission: SevenDaySubmission | null
  current_decision: SevenDayDecision | null
}

export type SevenDayCounts = {
  /** Days per status across the whole filtered scope (not just the page). */
  by_status: Record<SevenDayStatus, number>
  overdue: number
  advance_for_approval: number
}

export type SevenDayPage = {
  groups: SevenDayGroup[]
  total_groups: number
  counts: SevenDayCounts
  /** All open advance requests in scope; `advance` is cut at 200, so advance_total > advance.length means a cut. */
  advance_total: number
  advance: SevenDayAdvance[]
}

export type SevenDayPageInput = {
  /** Null only together with a guardId (that guard's history across both clients). */
  clientKind: SevenDayClientKind | null
  /** Default: every status except void. */
  statuses?: SevenDayStatus[]
  detachmentId?: string
  saId?: string
  guardId?: string
  search?: string
  overdueOnly?: boolean
  offset?: number
  /** 1..100, default 25. */
  limit?: number
}

export type SevenDayLookupKey = { guardId: string; workDate: string }

/** Why a (guard, date) has, or has not, a case: `case` = a readable non-void row; the others explain the absence. */
export type SevenDayEligibility = 'case' | 'pre_floor' | 'awaiting_sync' | 'inactive'

export type SevenDayLookupRow = {
  guard_id: string
  work_date: string
  duty_id: string | null
  status: SevenDayStatus | null
  client_kind: SevenDayClientKind | null
  eligible: SevenDayEligibility
}

/** seven_day_status(): `active` = durably switched on, `floor` = first work date covered, `paused` = reconcile paused. */
export type SevenDayControlStatus = { active: boolean; floor: string | null; paused: boolean }

/** The row each write function returns per day / request. */
export type SevenDayWriteRow = { id: string; status: SevenDayStatus; version: number }
/** A day write's row, plus the day as re-read after the write (null when the re-read did not work or saw a newer version): the queue paints it whole. */
export type SevenDayDayWriteRow = SevenDayWriteRow & { day: SevenDayDay | null }
export type SevenDayAdvanceWriteRow = { id: string; status: SevenDayAdvanceStatus; version: number }
export type SevenDayAdvanceSubmitRow = SevenDayAdvanceWriteRow & { expected_date: string }

/** Every write answers `{ ok: true, data }` or `{ error }` with fixed words. */
export type SevenDayWriteResult<T> = { ok: true; data: T } | { error: string }

/** The most cases one bulk approve or bulk return takes. */
export const SEVEN_DAY_MAX_BULK_CASES = 50
/** One case of a bulk approve or return: days of one guard and streak, each with the version shown when it was ticked. */
export type SevenDayApproveCase = { ids: string[]; versions: number[] }
/** What happened to one case of a run. `refused` = nothing was saved; `unknown` = it may have been saved; `not_tried` = the run stopped before it. */
export type SevenDayCaseResult<S extends string> =
  | { outcome: S; rows: SevenDayWriteRow[] }
  | { outcome: 'refused'; error: string }
  | { outcome: 'unknown' }
  | { outcome: 'not_tried' }
export type SevenDayApproveCaseResult = SevenDayCaseResult<'approved'>
/** One case to file a reason for: days of one guard and streak, the versions shown, and the reason. */
export type SevenDayFileCase = { ids: string[]; versions: number[]; preset: string; text: string; asked?: boolean | null }
/** `data` has one entry per sent case, in the order sent. `{ error }` = nothing was approved. */
export type SevenDayApproveResult = SevenDayWriteResult<SevenDayApproveCaseResult[]>
/** The same for a bulk return: `{ error }` = nothing was returned. */
export type SevenDayReturnResult = SevenDayWriteResult<SevenDayCaseResult<'returned'>[]>
/** Every load answers `{ ok: true, data }` or `{ error }` (a failure is never an empty list). */
export type SevenDayLoadResult<T> = { ok: true; data: T } | { error: string }
/** Every open case of one client (a day waiting for a reason, or returned), with every open advance request. */
export type SevenDayOpenList = {
  groups: SevenDayGroup[]
  /** The list is cut: never read as "all done", never totalled. */
  truncated: boolean
  advance: SevenDayAdvance[]
  /** All open advance requests in scope; more than advance.length means a cut. */
  advanceTotal: number
}
