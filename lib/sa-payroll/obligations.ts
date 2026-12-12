// lib/sa-payroll/obligations.ts
//
// "What does each SA still owe?" — the shared denominator for the unsubmitted
// nudge, the weekly SA digest, and the compliance matrix.
//
// WHY THIS EXISTS: the obvious source for "unsubmitted DMCs" is the draft rows
// in `sa_payroll_dmcs`, and that is exactly the wrong source. A DMC row only
// exists once an SA has interacted with that period, so an SA who never opened
// the page at all has NO row and is invisible to any query over that table —
// the worst offender looks compliant. The obligation set is therefore derived
// from the SA ROSTER × the SA payroll PERIODS, with the DMC rows joined in as
// evidence of progress rather than as the row source. A period with no row is a
// first-class `missing` state.
//
// Pure: the caller fetches the roster (lib/sa-payroll/roster.ts), the periods
// (lib/sa-payroll/periods.ts) and the DMC rows, and passes `today` in so the
// elapsed/overdue judgements stay deterministic.

import type { SaPeriod } from './periods'

/**
 * Per (SA, period) state.
 *  - `missing`   — no DMC row at all: the SA never even opened the period.
 *  - `draft`     — a row exists but was never submitted (or was sent back).
 *  - `submitted` — submitted, awaiting a decision.
 *  - `approved` / `denied` — decided.
 */
export type ObligationStatus = 'missing' | 'draft' | 'submitted' | 'approved' | 'denied'

/** The two states that mean "the SA still owes this period". */
export const OWED_STATUSES: ObligationStatus[] = ['missing', 'draft']

export type ObligationCell = {
  saId: string
  period: SaPeriod
  status: ObligationStatus
  /** Present only when a DMC row exists — the deep link target. */
  dmcId: string | null
  /** The period has fully elapsed, so a submission is genuinely expected. */
  elapsed: boolean
  /** Elapsed AND past the period's DMC submission date AND still owed. */
  overdue: boolean
  /** `payroll_periods.dmc_submission_date`, when the period carries one. */
  deadline: string | null
  /**
   * The whole period ended before this SA's first sound-off ever, so a
   * submission was never physically possible — the ledger had nothing to pair.
   * Pre-data cells are left-censored history, not non-compliance (same logic as
   * the duty-streak metrics): they are excluded from submission rates and never
   * owed/overdue/nudged. Only set when the caller KNOWS the SA's first-activity
   * date; an SA with no sound-offs at all gets `false` everywhere, because
   * "no data yet" is exactly what being the worst offender looks like.
   */
  preData: boolean
}

/**
 * A DMC row as evidence of progress.
 *
 * ⚠️ MATCHED BY WINDOW, NOT BY PERIOD ID. Every SA payroll window exists twice in
 * `payroll_periods` — one row per batch, same dates, same `period_code`, different
 * `id` — and in production every `sa_payroll_dmcs` row points at ONE batch's
 * twins. `filterSaPeriods` keeps only one twin per window, so keying on
 * `payroll_period_id` would report `missing` for every period whenever the
 * surviving twin happened to be the other one: the compliance grid would read
 * 0% across the board and the weekly digest would email every SA about periods
 * they had already submitted. Matching on `period_start|period_end` is immune to
 * which twin survives.
 *
 * `v_sa_payroll_dmc_rows` already exposes the flattened window, so callers can
 * select these fields directly.
 */
export type DmcEvidence = {
  id: string
  sa_id: string
  period_start: string | null
  period_end: string | null
  review_status: string
  submitted_at: string | null
}

/** Window key shared by both sides of the match. */
export function windowKey(saId: string, start: string, end: string): string {
  return `${saId}|${start}|${end}`
}

/** Pure: fold one DMC row into its obligation status. */
export function dmcStatus(row: DmcEvidence | undefined): ObligationStatus {
  if (!row) return 'missing'
  if (row.review_status === 'approved') return 'approved'
  if (row.review_status === 'denied') return 'denied'
  return row.submitted_at ? 'submitted' : 'draft'
}

/** How far a row got, for picking a winner when two rows share one window.
 *  Any decided/submitted state beats an untouched draft. */
function rank(row: DmcEvidence): number {
  const s = dmcStatus(row)
  return s === 'approved' ? 4 : s === 'denied' ? 3 : s === 'submitted' ? 2 : 1
}

/**
 * Pure: the full (SA × period) grid.
 *
 * `periods` should already be the SA (bi-monthly) set — pass the output of
 * `filterSaPeriods`. Periods that have not STARTED yet are dropped entirely:
 * nobody owes a period that hasn't begun, and including them was what made the
 * old queue look like it had 74 outstanding items.
 *
 * `deadlines` maps period id → `dmc_submission_date`; a period without one can
 * still be `elapsed` but never `overdue`, because there is no date to be late
 * against.
 *
 * `firstActivityBySa` maps SA id → the PHT date of their first sound-off ever
 * (see `readFirstSoundoffDates` in roster.ts, which reports a failed read instead of guessing). When present, a cell whose whole
 * period ended before that date is flagged `preData` — left-censored history
 * that predates the SA's data, excluded from owed/overdue and from the
 * compliance denominator. A missing or null entry means no exemption.
 */
export function computeObligations(input: {
  saIds: string[]
  periods: SaPeriod[]
  dmcs: DmcEvidence[]
  deadlines?: Record<string, string | null>
  firstActivityBySa?: Record<string, string | null>
  today: string
}): ObligationCell[] {
  const { saIds, dmcs, deadlines = {}, firstActivityBySa = {}, today } = input
  const periods = input.periods.filter((p) => p.start_date <= today)

  const byKey = new Map<string, DmcEvidence>()
  for (const d of dmcs) {
    if (!d.period_start || !d.period_end) continue
    const key = windowKey(d.sa_id, d.period_start, d.period_end)
    // Two DMC rows CAN land on one window (one per batch twin). Prefer the one
    // that got furthest: a submitted row must never be shadowed by an untouched
    // draft on its twin, or the SA gets chased for work they filed.
    const prior = byKey.get(key)
    if (!prior || rank(d) > rank(prior)) byKey.set(key, d)
  }

  const out: ObligationCell[] = []
  for (const saId of saIds) {
    const firstActivity = firstActivityBySa[saId] ?? null
    for (const period of periods) {
      const row = byKey.get(windowKey(saId, period.start_date, period.end_date))
      const status = dmcStatus(row)
      const elapsed = period.end_date < today
      const deadline = deadlines[period.id] ?? null
      // A DMC row on a pre-data period (an SA poked at ancient history) still
      // counts as pre-data for OWING purposes, but keeps its status for display.
      const preData = elapsed && !!firstActivity && period.end_date < firstActivity
      const owed = OWED_STATUSES.includes(status)
      out.push({
        saId,
        period,
        status,
        dmcId: row?.id ?? null,
        elapsed,
        overdue: owed && elapsed && !preData && !!deadline && deadline < today,
        deadline,
        preData,
      })
    }
  }
  return out
}

/** Pure: the cells one SA still owes, oldest period first — the nudge / digest
 *  payload. Only ELAPSED periods: chasing an SA for the period they are
 *  currently working is noise, not compliance. Pre-data periods are excluded —
 *  nudging an SA about a period that predates their first sound-off asks for
 *  something that never existed. */
export function owedBySa(cells: ObligationCell[], saId: string): ObligationCell[] {
  return cells
    .filter((c) => c.saId === saId && c.elapsed && !c.preData && OWED_STATUSES.includes(c.status))
    .sort((a, b) => (a.period.start_date < b.period.start_date ? -1 : 1))
}

export type ComplianceRow = {
  saId: string
  /** One cell per period, newest period first (matrix column order).
   *  Includes pre-data cells so the matrix can render them hatched. */
  cells: ObligationCell[]
  /** Elapsed periods EXCLUDING pre-data cells — the compliance denominator. */
  elapsedCount: number
  submittedCount: number
  owedCount: number
  overdueCount: number
  /** Cells whose period predates this SA's first sound-off — shown, not counted. */
  preDataCount: number
  /** Percent of countable elapsed periods with a submission
   *  (submitted/approved/denied). Null when the SA has no countable elapsed
   *  period yet — a brand-new SA is not 0%. */
  submissionRate: number | null
  /** Oldest owed period's start date, for "worst offender first" ordering. */
  oldestOwedStart: string | null
}

/** Pure: per-SA roll-up for the compliance matrix. Pre-data cells stay in
 *  `cells` for rendering but are excluded from every count and from the rate —
 *  a period that ended before the SA's first sound-off is left-censored
 *  history, not a miss. */
export function computeComplianceRows(cells: ObligationCell[], saIds: string[]): ComplianceRow[] {
  return saIds.map((saId) => {
    const mine = cells
      .filter((c) => c.saId === saId)
      .sort((a, b) => (a.period.start_date < b.period.start_date ? 1 : -1))
    const elapsed = mine.filter((c) => c.elapsed && !c.preData)
    const submitted = elapsed.filter((c) => !OWED_STATUSES.includes(c.status))
    const owed = elapsed.filter((c) => OWED_STATUSES.includes(c.status))
    return {
      saId,
      cells: mine,
      elapsedCount: elapsed.length,
      submittedCount: submitted.length,
      owedCount: owed.length,
      overdueCount: elapsed.filter((c) => c.overdue).length,
      preDataCount: mine.filter((c) => c.elapsed && c.preData).length,
      submissionRate: elapsed.length === 0
        ? null
        : Math.round((submitted.length / elapsed.length) * 100),
      oldestOwedStart: owed.length === 0
        ? null
        : owed.map((c) => c.period.start_date).sort()[0],
    }
  })
}
