// lib/dashboard/role-home/fetchers/guard/service-milestone.ts
// Guard-facing "Years of Service" snapshot (guard portal home). Scoped
// entirely server-side to the ONE resolved employeeId the page already
// computed (findEmployeeIdForUser — real guards; admin ?as= preview for
// admin viewers) — never a client-supplied id, and never a broader query.
//
// Uses the caller's own session-scoped client (same as every sibling
// guard-home fetcher — see streak.ts, soundoff-state.ts), NOT the
// service-role admin client: verified live that a guard-authenticated
// session can read (a) their own v_guard_experience_days row and (b) their
// own open employment episode under the existing RLS (both tables carry a
// blanket "any active authenticated user" SELECT policy — CLAUDE.md #6/#9
// still forbids `lib/supabase/admin.ts` reaching the browser, which this
// avoids entirely by not needing it). experience_milestone_awards needed a
// narrowly-scoped self-read RLS policy (migration
// 20260726180000_experience_milestone_awards_guard_self_read.sql) — a guard
// may read ONLY their own row, and ONLY status='awarded' rows (never
// 'prepared'/'skipped') — live-verified before this fetcher was written.
//
// ─── DECISION 2026-08-27 — this card means EAGLE WATCH TENURE ───────────────
// It reads `ew_days` and MUST NOT be changed to `ew_days + outside_days`.
// Recorded here because the question has now been raised twice; three reasons:
//
//  1. Vocabulary. The app already keeps the two concepts apart everywhere
//     else. "Years of Service" / "Length of Service" = Eagle Watch tenure
//     (profile Basic Information + Detailed History, both `yearsOfService`).
//     "Years of Experience" / "Total experience" = EW + outside (the Guard
//     Profiling tab's `ewYears + outsideYears`, placement-finder's
//     `(ew_days + outside_days) / 365.25`, the Experience KPI tiles, and the
//     "EW yrs" / "Outside yrs" split on the Experience tables). Summing here
//     would make this the ONE screen where "Years of Service" means the other
//     thing — and it is the screen a guard sees, so the mismatch would surface
//     as an argument with HR, not as a reporting nit.
//
//  2. It is an AWARD clock, not a résumé. `nextMilestone` and the awarded
//     badge are the same 1/5/10-year clock the HR Awards worklist actions.
//     Feeding it outside service would promise a guard a milestone HR will
//     never award, which is worse than showing a smaller true number.
//
//  3. There is nothing to add. `employee_prior_employment` and
//     `employee_work_experience` are both EMPTY in prod, so `outside_days` is
//     0 for all 11,036 rows of `v_guard_experience_days`. Switching today is a
//     no-op that would silently redefine the card on the day HR starts
//     encoding prior employment — the worst time to discover the change.
//
// If total industry experience is ever wanted on the guard portal, it belongs
// in a SEPARATE card titled with the other term ("Years of Experience"), so
// both numbers can be true at once.
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DAYS_PER_YEAR } from '@/lib/experience/constants'
import { anniversaryYears } from '@/lib/experience/selectors'
import { nextMilestone, type NextMilestone } from '@/lib/experience/milestone-progress'

export type GuardServiceSnapshot = {
  /** Whole completed years of service — the dignified headline figure. */
  years: number
  /** Next 1/5/10-yr milestone ahead of `years`, or null once all are passed
   *  (or when there's no open-stint start to clock from — legacy data gap). */
  nextMilestone: NextMilestone | null
  /** Highest milestone actually AWARDED (status='awarded') for this guard,
   *  or null if none yet. Only ever populated from awarded rows — never
   *  'prepared'/'skipped' (RLS itself only exposes 'awarded' to a guard). */
  awardedMilestoneYears: number | null
}

type ExpRow = { ew_days: number; has_usable_start: boolean }
type EpisodeRow = { start_date: string }
type AwardRow = { milestone_years: number }

/**
 * Null return means "don't show the card" — mirrors the admin profile
 * header chip's own has_usable_start gate (lib/experience unknown-start
 * rule): an unknown start must never render as a wrong or zero figure.
 */
export async function getGuardServiceSnapshot(
  supabase: unknown, employeeId: string,
): Promise<GuardServiceSnapshot | null> {
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const [expRes, episodeRes, awardsRes] = await Promise.all([
    sb.from('v_guard_experience_days')
      .select('ew_days, has_usable_start')
      .eq('employee_id', employeeId)
      .maybeSingle(),
    sb.from('employee_employment_episodes')
      .select('start_date')
      .eq('employee_id', employeeId)
      .is('exit_reason', null)
      .order('start_date', { ascending: false })
      .limit(1)
      .maybeSingle(),
    sb.from('experience_milestone_awards')
      .select('milestone_years')
      .eq('employee_id', employeeId)
      .eq('status', 'awarded'),
  ])

  const expRow = expRes.data as ExpRow | null
  if (!expRow || !expRow.has_usable_start) return null

  // Current open-stint start drives BOTH the headline years and the next-
  // milestone math (anniversaryYears/nextMilestone) — the same clock the
  // Awards worklist uses, so a guard's own figure never contradicts what HR
  // will eventually action. Only legacy guards with no employment-episode
  // history at all (pre-migration data gap) fall back to the merged
  // ew_days total with no milestone tracking, matching what
  // milestonesForMonth already does (it skips facts with `os == null`).
  //
  // Note this clocks the CURRENT stint, so a rehired guard's card can read
  // lower than the admin profile's "Years of Service" row (which uses
  // `employees.start_date`, the original hire). That divergence is deliberate
  // — the award clock restarts on rehire — so don't "reconcile" the two.
  const os = (episodeRes.data as EpisodeRow | null)?.start_date ?? null
  const years = os != null ? anniversaryYears(os, today) : Math.floor(expRow.ew_days / DAYS_PER_YEAR)
  const milestone = os != null ? nextMilestone(os, today) : null

  const awardedYears = ((awardsRes.data ?? []) as AwardRow[]).map((r) => r.milestone_years)
  const awardedMilestoneYears = awardedYears.length ? Math.max(...awardedYears) : null

  return { years, nextMilestone: milestone, awardedMilestoneYears }
}
