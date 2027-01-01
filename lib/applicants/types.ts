// lib/applicants/types.ts
//
// Shared words of the applicants line. Pure: imported by client pages, server routes and tests.
// The database (supabase/migrations/20270405100000_applicants_line.sql) is the authority on every value here.

export type StageKey = 'new' | 'requirement_completion' | 'returned' | 'passed' | 'endorsed' | 'failed' | 'backout'
export type LineState = 'waiting' | 'called' | 'with_interviewer' | 'done' | 'not_here' | 'left'
export type PositionKey = 'security_guard' | 'supervisor' | 'security_assistant' | 'office'

export const POSITION_KEYS: readonly PositionKey[] = ['security_guard', 'supervisor', 'security_assistant', 'office']

export const STAGE_LABELS: Record<StageKey, string> = {
  new: 'New Today',
  requirement_completion: 'Requirement Completion',
  returned: 'Returned',
  passed: 'Passed',
  endorsed: 'Endorsed to Deployment',
  failed: 'Failed',
  backout: 'Back-out',
}

/** The status changes `applicant_set_stage` accepts: a test keeps this equal to the list in the migration. */
export const STAGE_MOVES: Record<StageKey, readonly StageKey[]> = {
  new: ['requirement_completion', 'passed', 'failed', 'backout'],
  requirement_completion: ['requirement_completion', 'passed', 'failed', 'backout'],
  returned: ['requirement_completion', 'passed', 'failed', 'backout'],
  passed: ['endorsed', 'requirement_completion', 'failed', 'backout'],
  endorsed: ['passed', 'backout'],
  failed: ['passed', 'new'],
  backout: ['passed', 'new'],
}

/** What a phone shows. Never a status, a session id or an applicant id. */
export type ApplyState =
  | { kind: 'none'; noCookie?: undefined }
  // noCookie: the poll came with no phone cookie, so this says nothing about a number already on screen. day: the
  // server's Manila queue day, because numbers start again each day
  | { kind: 'none'; noCookie: true; day: string }
  | { kind: 'welcome_back'; firstName: string }
  | {
      kind: 'in_line'
      firstName: string
      number: number
      line: LineState
      table: number | null
      ahead: number | null
      calledAt: string | null
    }

export type RegisterInput = {
  firstName: string
  lastName: string
  cell: string
  position: PositionKey
  adult: true
  consent: true
  code: string
  turnstileToken: string | null
}

export type RegisterField = 'name' | 'cell' | 'position' | 'adult' | 'consent' | 'code'

export type ApplyError =
  | 'invalid'
  | 'wrong_code'
  | 'closed'
  | 'rate_limited'
  | 'verification_failed'
  | 'no_session'
  | 'try_again'

/** POST /api/public/apply/register and /number; GET /state answers the ok shape or `try_again`. */
export type ApplyReply = { ok: true; state: ApplyState } | { ok: false; error: ApplyError; field?: RegisterField }

export type ScreenCall = { number: number; table: number; calledAt: string }

/**
 * GET /api/public/apply/screen. `bad_key` (404) means the key is wrong or ended.
 * POST /screen answers `{ ok: true }` or the same refusals.
 */
export type ScreenReply =
  | { ok: true; day: string; code: string; calling: ScreenCall[]; next: number[] }
  | { ok: false; error: 'bad_key' | 'rate_limited' | 'try_again' }

/** The seven statuses in the order HR's page shows them. */
export const STAGE_KEYS: readonly StageKey[] = ['new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout']

/** The documents `applicant_set_stage` accepts as lacking. */
export type LackingKey =
  | 'security_license'
  | 'nbi_clearance'
  | 'police_clearance'
  | 'barangay_clearance'
  | 'drug_test'
  | 'neuro_psych'
  | 'medical_cert'
  | 'chest_xray'
  | 'training_sbr'

export const LACKING_KEYS: readonly LackingKey[] = [
  'security_license',
  'nbi_clearance',
  'police_clearance',
  'barangay_clearance',
  'drug_test',
  'neuro_psych',
  'medical_cert',
  'chest_xray',
  'training_sbr',
]

/** What an interviewer can recommend (`applicant_save_interview`). */
export type Recommendation = 'pass' | 'complete_requirements' | 'further_evaluation' | 'fail'

export const RECOMMENDATION_KEYS: readonly Recommendation[] = ['pass', 'complete_requirements', 'further_evaluation', 'fail']
