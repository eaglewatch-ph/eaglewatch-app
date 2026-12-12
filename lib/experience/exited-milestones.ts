// lib/experience/exited-milestones.ts
//
// Closes the one documented gap in the Loyalty Awards worklist (see
// app/dashboard/admin/human-resources/experience/awards/data.ts): a PENDING
// milestone (no experience_milestone_awards row) for a guard who has since
// exited can't be derived from `milestonesForMonth` because that function
// anchors on the guard's CURRENT open-stint start (`GuardFact.os`) — which
// goes null the moment the guard's episode closes.
//
// The fix: derive the anniversary from the CLOSED terminal episode itself.
// Its `start_date` is the stint start (same role `os` plays for an active
// guard); its `end_date` is the exit. A milestone only "counts" if its
// anniversary date falls on or before that exit — a guard who left in month
// 4 of their 5th year never reached the 5-year mark.
//
// Pure module — no Supabase/server imports — so it's cheap to unit test and
// safe to import from anywhere.
import { MILESTONE_YEARS, isNeverStartedExit } from './constants'
import { anniversaryYears, isLeapYear } from './selectors'

/** The columns this module needs from a closed `employee_employment_episodes`
 *  row. Callers pass rows already filtered to terminal exit reasons
 *  (`.in('exit_reason', TERMINAL_EXIT_REASONS)`) — this module additionally
 *  drops any row missing a date or a reason, since a "closed terminal
 *  episode" without one of those isn't reconstructible. */
export type TerminalEpisode = {
  employee_id: string
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  detachment_id: string | null
}

/** One reconstructed milestone for an exited guard. Deliberately NOT a
 *  `MilestoneAwardRow` — name/code/detachment-name resolution is the
 *  caller's job (it already has the id->meta maps); this keeps the module
 *  pure and dependency-free. `detachmentId` is passed through raw so the
 *  caller can resolve it via its existing `det()` helper. */
export type ExitedMilestoneRow = {
  employeeId: string
  milestoneYears: number
  anniversaryDate: string   // 'YYYY-MM-DD', clamped Feb-29 -> Feb-28 for display
  monthKey: string          // 'YYYY-MM' the anniversary falls in
  detachmentId: string | null
  exitedAt: string          // episode end_date
  exitReason: string        // episode exit_reason
}

/**
 * Reconstructs milestone anniversaries that an exited guard actually reached
 * before their exit, for closed terminal episodes whose anniversary falls in
 * one of `months`.
 *
 * Mirrors `milestonesForMonth`'s anniversary math exactly (same raw/unclamped
 * day for the year count via `anniversaryYears`, same Feb-29 -> Feb-28 clamp
 * for the display date in non-leap years) but sources the stint start from
 * the episode's `start_date` instead of `GuardFact.os`, and adds the one rule
 * `milestonesForMonth` doesn't need: the milestone only counts if its
 * anniversary date is on or before the episode's `end_date` — a milestone
 * that would have landed after the exit was never reached.
 */
export function reconstructExitedMilestones(
  episodes: TerminalEpisode[],
  months: string[],
): ExitedMilestoneRow[] {
  const milestoneSet = new Set(MILESTONE_YEARS)
  const rows: ExitedMilestoneRow[] = []

  for (const ep of episodes) {
    if (ep.start_date == null || ep.end_date == null || ep.exit_reason == null) continue
    // A back-out never served, so its date span can't yield a SERVICE
    // milestone — without this, a misfiled long backout (57 live rows span
    // >90 days, the longest 922) whose end lands in-window would put a
    // pending 1-year certificate on the worklist for a guard whose
    // experience the SQL layer now correctly reports as zero. The caller's
    // episode fetch stays TERMINAL-wide because exitedContextLookup below
    // legitimately treats a back-out as "no longer on roster".
    if (isNeverStartedExit(ep.exit_reason)) continue
    const sm = ep.start_date.slice(5, 7)   // anniversary month = start month
    const sd = ep.start_date.slice(8, 10)

    for (const monthKey of months) {
      const year = monthKey.slice(0, 4)
      // Raw (unclamped) start day for the year count — see milestonesForMonth
      // for why this is safe even for a Feb-29 start.
      const rawAnniversary = `${year}-${sm}-${sd}`
      if (rawAnniversary.slice(0, 7) !== monthKey) continue

      const years = anniversaryYears(ep.start_date, rawAnniversary)
      if (!milestoneSet.has(years)) continue

      const isFeb29 = sm === '02' && sd === '29'
      const displayDay = isFeb29 && !isLeapYear(Number(year)) ? '28' : sd
      const anniversaryDate = `${year}-${sm}-${displayDay}`

      // The single most important rule: a milestone that would have fallen
      // after the exit was never reached — don't invent an award for it.
      if (anniversaryDate > ep.end_date) continue

      rows.push({
        employeeId: ep.employee_id,
        milestoneYears: years,
        anniversaryDate,
        monthKey,
        detachmentId: ep.detachment_id,
        exitedAt: ep.end_date,
        exitReason: ep.exit_reason,
      })
    }
  }

  // Dedupe by milestone key. A guard can hold two overlapping terminal
  // episodes with the same start_date (seen live: one closed 2026-05-29 and
  // another 2026-05-30 for the same stint), and both reproduce the SAME
  // anniversary — which rendered that guard twice on the worklist and
  // double-counted them in every tab total. The caller dedupes reconstructed
  // rows against computed rows and award rows, but nothing deduped this list
  // against itself. Keep the earliest end_date, matching exitedContextLookup's
  // tie-break so a row's Exited chip doesn't change date once it's actioned.
  const byKey = new Map<string, ExitedMilestoneRow>()
  for (const row of rows) {
    const key = `${row.employeeId}|${row.milestoneYears}|${row.anniversaryDate}`
    const prev = byKey.get(key)
    if (prev == null || row.exitedAt < prev.exitedAt) byKey.set(key, row)
  }

  return [...byKey.values()].sort(
    (a, b) => b.milestoneYears - a.milestoneYears || (a.anniversaryDate < b.anniversaryDate ? -1 : 1),
  )
}

/**
 * Builds a lookup answering "was this guard already gone when this milestone
 * landed?" for a milestone that is NOT reconstructed — i.e. one whose award
 * row already exists in the DB (the worklist's `syntheticRows`).
 *
 * `reconstructExitedMilestones` above only ever produces rows that have no DB
 * award row, so the moment one is actioned (Skip / Prepare) it stops being
 * reconstructed and comes back as a synthetic row instead — which, without
 * this lookup, would silently LOSE its `Exited` marking. That makes the
 * marking disappear exactly when you act on it, so a sweep can't be verified
 * afterwards on the Skipped tab. This restores it from the same source of
 * truth the reconstruction used.
 *
 * The test is deliberately the episode WINDOW (`start_date <= anniversary <=
 * end_date`), not merely "this employee has some terminal episode": a
 * reapplied guard who is on the roster again today still has a closed episode
 * from their previous stint, and their CURRENT milestones must not be labelled
 * exited. Ties (overlapping episodes shouldn't exist, but don't assume it)
 * resolve to the earliest `end_date` — the stint the milestone was reached in.
 */
export function exitedContextLookup(
  episodes: TerminalEpisode[],
): (employeeId: string, anniversaryDate: string) => { date: string; reason: string } | null {
  const byEmployee = new Map<string, TerminalEpisode[]>()
  for (const ep of episodes) {
    if (ep.start_date == null || ep.end_date == null || ep.exit_reason == null) continue
    const list = byEmployee.get(ep.employee_id)
    if (list) list.push(ep)
    else byEmployee.set(ep.employee_id, [ep])
  }

  return (employeeId, anniversaryDate) => {
    const list = byEmployee.get(employeeId)
    if (!list) return null
    let best: TerminalEpisode | null = null
    for (const ep of list) {
      if (ep.start_date! > anniversaryDate || anniversaryDate > ep.end_date!) continue
      if (best == null || ep.end_date! < best.end_date!) best = ep
    }
    return best ? { date: best.end_date!, reason: best.exit_reason! } : null
  }
}
