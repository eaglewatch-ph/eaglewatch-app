// lib/dmc/guard-addability.ts
//
// Decides whether a guard may be added to a DMC period, and renders the
// explanatory tag shown next to their name in the "Add Guard to DMC" picker.
//
// Client-safe on purpose: no server-only imports (no `next/headers`, no
// `lib/supabase/server`). The modal is a `'use client'` component and imports
// both the classifier and the formatter directly. Same reasoning as
// `lib/dtr-reason.ts` — see CLAUDE.md "Additional traps".
//
// ── Why this exists ────────────────────────────────────────────────────────
// The picker used to offer only EMPLOYEE_ON_DUTY_COUNTED_STATUSES
// (on_duty / borrowed), so a guard who worked the first half of a payroll
// period and then went on leave vanished from the picker entirely — the SA
// searched their name, got "No matches", and had no way to encode the hours
// the guard had genuinely rendered.
//
// The question the picker actually needs to answer is NOT "is this guard on
// duty right now" but "was this guard at a post during any part of this
// period". That is a date-overlap question, so it is answered with dates —
// and it applies to every out-status, not just the eight leave types. A guard
// suspended on the 24th, or one who went AWOL on the 24th, worked the 16th
// through the 23rd exactly like a guard who went on vacation leave on the
// 24th, and has exactly the same hours owed. (Owner decision, 2026-08-06.)

import {
  EMPLOYEE_ON_DUTY_COUNTED_STATUSES,
  EMPLOYEE_OUT_GUARD_TRACKER_STATUSES,
} from '@/lib/employee-statuses'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'

/**
 * Where a guard sits relative to a DMC period.
 *
 * - `on_duty`  — on_duty / borrowed. Always addable, no tag. The pre-existing
 *                behaviour, unchanged.
 * - `addable`  — currently out, but the out-spell does not cover the whole
 *                period, so real duty was rendered inside it. Addable, tagged.
 * - `blanketed`— out for the entire period (or out with no dates at all, which
 *                we treat the same way — see `classifyDmcAddability`). Shown
 *                greyed-out and non-selectable, with the reason.
 */
export type DmcAddability = 'on_duty' | 'addable' | 'blanketed'

/** The guard's active out-spell, read from `guard_movement_reports`. */
export type OutSpell = {
  /** `guard_movement_reports.effective_date` — when the out-spell began. */
  effectiveDate: string | null
  /** `guard_movement_reports.expected_return` — when they are due back. */
  expectedReturn: string | null
}

export type AddabilityInput = {
  /** `employees.status`. */
  status: string | null
  /** Active movement row for this guard, or null if none was found. */
  spell: OutSpell | null
  /** Period bounds, `YYYY-MM-DD`. */
  periodStart: string
  periodEnd: string
}

const ON_DUTY: ReadonlySet<string> = new Set(EMPLOYEE_ON_DUTY_COUNTED_STATUSES)
const OUT: ReadonlySet<string> = new Set(EMPLOYEE_OUT_GUARD_TRACKER_STATUSES)

/** True for the eight leave statuses, which read better with an "On " prefix. */
const LEAVE_STATUSES: ReadonlySet<string> = new Set([
  'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
  'on_paternity_leave', 'on_201_completion_leave', 'on_training_leave', 'on_educational_leave',
])

/**
 * Classify a guard against a DMC period.
 *
 * All dates are plain `YYYY-MM-DD` strings, so lexicographic comparison IS
 * chronological comparison — no Date construction, no timezone exposure.
 * (`guard_movement_reports.effective_date` / `expected_return` are DATE
 * columns and arrive from PostgREST already in this form.)
 *
 * The test is deliberately asymmetric: a guard is hidden only on POSITIVE
 * EVIDENCE that their out-spell covered the whole period. Absence of evidence
 * is not evidence of absence, and defaulting the unknown case to "hidden"
 * would recreate the very bug this module exists to fix. So:
 *
 *   blanketed  ⟺  we know when the spell started (`effectiveDate` is present)
 *                 AND it started on or before the period did
 *                 AND it has not ended by the time the period does
 *                 (`expectedReturn` is null, or falls after `periodEnd`).
 *
 *   addable    ⟺  anything else.
 *
 * The two ways a guard earns `addable` on real dates are the ones the owner
 * described:
 *
 *   a) `effectiveDate > periodStart` — the spell began after the period was
 *      already running, so they worked the days before it started.
 *      ("Worked, then left.")
 *   b) `expectedReturn <= periodEnd` — the spell ends on or before the period
 *      does, so they are back at a post before it closes.
 *      ("Returns mid-period.")
 *
 * Case (b) also picks up a useful edge: a guard whose `expected_return` has
 * already passed but whose status was never flipped back to on_duty (a stale
 * out-status, which the Overdue Out-Guards anomaly exists to catch). They were
 * back at a post for the period, so they SHOULD be addable — and they are.
 *
 * ── Why the unknown case is addable ───────────────────────────────────────
 * 42 of the ~100 out-guards in production carry an out-status with NO active
 * `guard_movement_reports` row at all (checked 2026-08-06) — the same
 * status-only cohort `loadOutGuards` renders via `statusOnlyRow`. We know
 * nothing about when their spell started, so we cannot show it covered the
 * period, so we do not hide them. The asymmetry is cheap in the wrong
 * direction and expensive in the right one: offering a guard who turns out to
 * have been out all period costs nothing (the SA simply encodes no cells, and
 * an added-but-unencoded guard contributes zero to every downstream figure),
 * whereas hiding a guard who actually worked leaves the SA at the same
 * dead-end "No matches" this whole change exists to remove.
 */
export function classifyDmcAddability(input: AddabilityInput): DmcAddability {
  const { status, spell, periodStart, periodEnd } = input

  if (status && ON_DUTY.has(status)) return 'on_duty'
  if (!status || !OUT.has(status)) {
    // Not an out-status we track (in-process, reserve/floating, or one of the
    // five permanent-out statuses). These never reach the picker — the pool
    // query filters them out — so this is a defensive default, not a path.
    return 'blanketed'
  }

  const start = spell?.effectiveDate ?? null
  const back = spell?.expectedReturn ?? null

  // No known start date → no evidence of blanketing → addable (see above).
  if (start == null) return 'addable'

  const startedBeforePeriod = start <= periodStart
  const stillOutAtPeriodEnd = back == null || back > periodEnd

  return startedBeforePeriod && stillOutAtPeriodEnd ? 'blanketed' : 'addable'
}

/**
 * "Jul 24" — date-only render anchored to noon UTC so it lands on the same
 * calendar day in every timezone. This is the `lint:tz`-approved pattern for
 * DATE columns (see CLAUDE.md invariant #5 and `returnChip` in
 * lib/dashboard/actions/out-guards.ts).
 */
export function formatSpellDate(date: string): string {
  return new Date(date + 'T12:00:00Z')
    .toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

/**
 * The explanatory tag shown beside an out-guard in the picker.
 *
 * Addable:   "On Vacation Leave since Jul 24"
 * Blanketed: "On Maternity Leave since Jul 11 · expected back Oct 11"
 *
 * Status labels come from MOVEMENT_LABEL so the picker speaks the same
 * vocabulary as the movement tracker and the guard profile — the eight leave
 * statuses take an "On " prefix ("On Sick Leave since …"), the discipline and
 * AWOL statuses read better without one ("Suspension since …", "AWOL
 * (Unverified) since …").
 *
 * Returns null for on-duty guards, who carry no tag at all.
 */
export function formatOutSpellTag(status: string | null, spell: OutSpell | null): string | null {
  if (!status || !OUT.has(status)) return null

  const label = MOVEMENT_LABEL[status] ?? status
  const head = LEAVE_STATUSES.has(status) ? `On ${label}` : label

  const since = spell?.effectiveDate ? ` since ${formatSpellDate(spell.effectiveDate)}` : ''
  const back = spell?.expectedReturn ? ` · expected back ${formatSpellDate(spell.expectedReturn)}` : ''

  return `${head}${since}${back}`
}
