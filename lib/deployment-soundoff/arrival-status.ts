// lib/deployment-soundoff/arrival-status.ts
//
// Pure derivation of a deployment's "arrival" state from the Assignment Order,
// the detachment's shift times, and the candidate presence signals. No DB / no
// next/headers — unit-testable. Used identically by every surface + the cron.

export type ArrivalShift = 'DS' | 'NS'

/**
 * `guard_movement_reports.review_status` values that represent an ACTIVE
 * assignment a guard must physically report for — i.e. the ones that generate an
 * arrival obligation. `acknowledged` is the original deployment-paperwork state;
 * `deployed` is the terminal state the Deployed-table workflow (PR #122) moves an
 * AO into once it's an actual deployment. Both mean "the guard is posted here and
 * owes an arrival confirmation", so arrival obligations are keyed off either.
 * (Borrowed/back-to-duty are intentionally excluded — different lifecycles.)
 */
export const ARRIVAL_OBLIGATION_STATUSES = ['acknowledged', 'deployed'] as const

export type DetachmentShiftTimes = {
  duty_ds_start: string | null // "HH:MM"
  duty_ns_start: string | null
}

export type ArrivalState = 'pending' | 'overdue' | 'confirmed'
export type ArrivalSatisfier = 'verified' | 'relayed' | 'dar' | 'soundoff'

export type ArrivalStatus = {
  state: ArrivalState
  late: boolean
  minutesLate: number | null
  satisfiedBy: ArrivalSatisfier | null
  satisfiedAt: string | null
  /** When the guard was due on post (shift start, or end-of-day if shift unknown). */
  expectedArrival: string
  deadline: string
  /** Confirmed only by a DAR / daily sound-off filed far too late to say when the guard arrived. */
  arrivalUnrecorded?: boolean
}

export type ArrivalSignals = {
  /** The explicit arrival: the live deployment_soundoff or the legacy ao_sounded_off, whichever is earlier. */
  explicit?: { soundedOffAt: string; method: 'verified' | 'relayed' } | null
  /** Earliest qualifying DAR present time_in (new detachment, >= effective date). */
  darTimeIn?: string | null
  /** Earliest qualifying daily soundoff start (new detachment, >= effective date). */
  soundoffStartAt?: string | null
}

const FALLBACK_START: Record<ArrivalShift, string> = { DS: '06:00', NS: '18:00' }
const DEFAULT_GRACE_MINUTES = 120
/** A DAR / daily sound-off later than this after the due time means the site started filing later, not that the guard arrived then. */
export const PASSIVE_ARRIVAL_MAX_MS = 48 * 60 * 60_000

/** Build a UTC Date for an HH:MM PHT clock time on a PHT calendar date.
 *  Mirrors lib/biometrics/violations/dar-coupled.ts:phtAt — inlined to keep this
 *  module pure (no cross-import into the violations layer). */
function phtAt(dateYmd: string, hhmm: string): Date {
  const [y, mo, d] = dateYmd.split('-').map(Number)
  const [h, mi] = hhmm.split(':').map(Number)
  // Fail loudly: a malformed date/time must not silently yield Invalid Date →
  // NaN deadline → an obligation that reads `pending` forever (never fires
  // overdue). This helper feeds an alerting cron, so silent-wrong is worse than
  // throwing. The cron wraps each row so one bad row can't abort the sweep.
  if ([y, mo, d, h, mi].some(Number.isNaN)) {
    throw new Error(`arrival-status: invalid PHT date/time "${dateYmd} ${hhmm}"`)
  }
  return new Date(Date.UTC(y, mo - 1, d, h - 8, mi, 0))
}

/** Parse an ISO instant to epoch ms, throwing loudly on Invalid Date (same
 *  rationale as phtAt). Routes every `new Date(string).getTime()` path so a
 *  corrupt timestamp can't silently mask an overdue obligation. */
function parseInstant(label: string, iso: string): number {
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) throw new Error(`arrival-status: invalid ${label} "${iso}"`)
  return t
}

export function computeArrivalDeadline(args: {
  effectiveDate: string
  shift: ArrivalShift | null
  shiftTimes: DetachmentShiftTimes
  acknowledgedAt: string
  graceMinutes?: number
}): { expectedArrival: Date; deadline: Date } {
  if (!args.shift) {
    // Shift unknown → end of the effective PHT day; never fire a false overdue.
    const eod = phtAt(args.effectiveDate, '23:59')
    const anchorMs = Math.max(eod.getTime(), parseInstant('acknowledgedAt', args.acknowledgedAt))
    return { expectedArrival: eod, deadline: new Date(anchorMs) }
  }
  const hhmm =
    (args.shift === 'DS' ? args.shiftTimes.duty_ds_start : args.shiftTimes.duty_ns_start) ||
    FALLBACK_START[args.shift]
  const expectedArrival = phtAt(args.effectiveDate, hhmm)
  const grace = args.graceMinutes ?? DEFAULT_GRACE_MINUTES
  const anchorMs = Math.max(expectedArrival.getTime(), parseInstant('acknowledgedAt', args.acknowledgedAt))
  return { expectedArrival, deadline: new Date(anchorMs + grace * 60_000) }
}

export function deriveArrivalState(args: {
  effectiveDate: string
  shift: ArrivalShift | null
  shiftTimes: DetachmentShiftTimes
  acknowledgedAt: string
  graceMinutes?: number
  signals: ArrivalSignals
  now: string
}): ArrivalStatus {
  const { expectedArrival, deadline } = computeArrivalDeadline(args)

  const candidates: { at: string; by: ArrivalSatisfier }[] = []
  if (args.signals.explicit) candidates.push({ at: args.signals.explicit.soundedOffAt, by: args.signals.explicit.method })
  if (args.signals.darTimeIn) candidates.push({ at: args.signals.darTimeIn, by: 'dar' })
  if (args.signals.soundoffStartAt) candidates.push({ at: args.signals.soundoffStartAt, by: 'soundoff' })
  candidates.sort(
    (a, b) => parseInstant('signal.at', a.at) - parseInstant('signal.at', b.at),
  )
  const isStale = (c: { at: string; by: ArrivalSatisfier }) =>
    (c.by === 'dar' || c.by === 'soundoff') && parseInstant('signal.at', c.at) - expectedArrival.getTime() > PASSIVE_ARRIVAL_MAX_MS
  // A stale passive signal still confirms the guard is on duty, but any other signal outranks it as the arrival time.
  const timed = candidates.find((c) => !isStale(c))
  const satisfier = timed ?? candidates[0] ?? null

  if (satisfier) {
    const lateMs = parseInstant('signal.at', satisfier.at) - expectedArrival.getTime()
    const arrivalUnrecorded = !timed
    const late = !arrivalUnrecorded && lateMs > 0
    return {
      arrivalUnrecorded,
      state: 'confirmed',
      late,
      // Rounds to the nearest minute (matches biometrics dar-coupled.ts): a
      // sound-off a few seconds past the shift start is late:true, minutesLate:0.
      minutesLate: late ? Math.round(lateMs / 60_000) : null,
      satisfiedBy: satisfier.by,
      satisfiedAt: satisfier.at,
      expectedArrival: expectedArrival.toISOString(),
      deadline: deadline.toISOString(),
    }
  }

  const overdue = parseInstant('now', args.now) > deadline.getTime()
  return {
    state: overdue ? 'overdue' : 'pending',
    late: false,
    minutesLate: null,
    satisfiedBy: null,
    satisfiedAt: null,
    expectedArrival: expectedArrival.toISOString(),
    deadline: deadline.toISOString(),
  }
}

// ---------------------------------------------------------------------------
// Sweep classification (pure) — what the overdue/reminder cron should fire for
// one obligation on a given tick. Kept here (next to the state machine it reads)
// so the cron's decision logic is unit-testable without a DB or a clock.
// ---------------------------------------------------------------------------

/** How long before the deadline a guard gets the "confirm your arrival" nudge. */
export const DEFAULT_REMINDER_WINDOW_MINUTES = 30

export type ArrivalSweepAction = {
  /** Rung 1 — the (mandatory) overdue alert to the on-site supervisor(s)
   *  (falls back to deployment officers when the detachment has no supervisor). */
  fireOverdue: boolean
  /** Fire the (optional) pre-deadline reminder to the guard. */
  fireReminder: boolean
  /** Rung 2 — escalate a still-overdue arrival to the deployment officers
   *  (admin pool), `tier1Minutes` after the deadline. */
  fireOfficerEscalation: boolean
  /** Rung 3 — escalate to the deployment manager (deployment-classified admins),
   *  `tier2Minutes` after the deadline. */
  fireManagerEscalation: boolean
}

/**
 * Decide what the sweep should fire for ONE obligation this tick. Idempotency
 * is the caller's responsibility via the four already-sent flags — once true,
 * the matching fire is suppressed so re-runs never double-send.
 *
 *  • Overdue (rung 1)       — `state === 'overdue'` and not yet notified.
 *                             Mandatory; fires regardless of whether the guard
 *                             has an account. Recipient = on-site supervisor(s);
 *                             falls back to deployment officers if no supervisor.
 *  • Reminder               — still `pending`, guard HAS an account, not yet
 *                             reminded, and `now` is inside the pre-deadline
 *                             window. Once overdue the reminder is moot.
 *  • Officer escalation (rung 2) — still `overdue`, not yet sent, and
 *                             `now >= deadline + tier1Minutes`. Recipient =
 *                             deployment officers (admin pool).
 *  • Manager escalation (rung 3) — still `overdue`, not yet sent, and
 *                             `now >= deadline + tier2Minutes`. Recipient =
 *                             deployment manager (deployment-classified admins).
 *
 * All three escalation rungs are deadline-relative and independent of each
 * other — a missed tier1 tick does not block tier2 (both fire together on
 * the next sweep past tier2). Pure: no DB, no `Date.now()`. A malformed
 * deadline suppresses reminder/escalation signals rather than throwing.
 */
export function classifyArrivalSweepAction(args: {
  status: ArrivalStatus
  now: string
  reminderWindowMinutes?: number
  tier1Minutes: number
  tier2Minutes: number
  overdueAlreadyNotified: boolean
  officerEscalationAlreadySent: boolean
  managerEscalationAlreadySent: boolean
  reminderAlreadySent: boolean
  guardHasAccount: boolean
}): ArrivalSweepAction {
  const { status } = args
  const overdue = status.state === 'overdue'
  const fireOverdue = overdue && !args.overdueAlreadyNotified

  const deadlineMs = new Date(status.deadline).getTime()
  const nowMs = new Date(args.now).getTime()
  const valid = !Number.isNaN(deadlineMs) && !Number.isNaN(nowMs)
  const past = (n: number) => valid && nowMs >= deadlineMs + n * 60_000

  const fireOfficerEscalation = overdue && !args.officerEscalationAlreadySent && past(args.tier1Minutes)
  const fireManagerEscalation = overdue && !args.managerEscalationAlreadySent && past(args.tier2Minutes)

  let fireReminder = false
  if (status.state === 'pending' && args.guardHasAccount && !args.reminderAlreadySent && valid) {
    const windowMin = args.reminderWindowMinutes ?? DEFAULT_REMINDER_WINDOW_MINUTES
    const msUntil = deadlineMs - nowMs
    fireReminder = msUntil > 0 && msUntil <= windowMin * 60_000
  }

  return { fireOverdue, fireOfficerEscalation, fireManagerEscalation, fireReminder }
}
