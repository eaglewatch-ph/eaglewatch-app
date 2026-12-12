// lib/experience/boomerang.ts
// "% of leavers rehired within 6 months" — the boomerang-rate KPI. Answers
// "when we lose someone, do they come back?", which neither Gained's
// rehireSharePct (share of gained YEARS carried by rehires — a gain-side
// composition figure) nor GainedRow.isRehire (a lifetime any-prior-stint flag)
// can: this one starts from the EXIT and asks whether a new stint followed it
// quickly enough to call the loss temporary.
//
// Three honesty rules, in the order they bit during design:
//
// 1. MATURED-ONLY DENOMINATOR. An exit can only be judged once its full
//    6-month observation window has elapsed. Counting a 2-month-old exit as
//    "didn't return" is premature; counting it only when the guard is already
//    back admits recent exits solely as successes and biases the rate UP
//    (classic censoring). So the headline divides returned-within-window by
//    exits ≥ BOOMERANG_WINDOW_DAYS old, and everything younger is reported
//    separately as `recent` (with `recentReturned` — confirmed boomerangs
//    that will enter the rate as their exits mature).
//
// 2. UNDATED EXITS CAN'T CLASSIFY EITHER WAY (the C1 caveat). An exit whose
//    end_date is the 2026-05-27 bulk-close placeholder has no real position in
//    time, so "within 6 months of it" is meaningless. Those rows are already
//    excluded upstream at the loader (lib/experience/load.ts drops the
//    date+source pair and counts them in `undatedExitCount`) — every row this
//    module sees carries a real exit date. Related but different: exits whose
//    closing episode lacks a START date are fine here (the return window keys
//    on the exit date, not the stint length), which is why this KPI has no
//    `dated/undated` split the way early-attrition does.
//
// 3. TRACKING-ERA CAVEAT. Exit history was bulk-encoded in May 2026
//    (EXIT_TRACKING_START_MONTH); dated exits before then are the recovered
//    slice. As of 2026-08, every matured exit predates the tracking start, so
//    the headline leans on that era until May-2026 exits mature (~Nov 2026).
//    The tile's `recentReturned` count carries the fresher signal meanwhile.
//
// Matching is per employee_id, like the rest of this pipeline (the facts RPC,
// gainedRows/lostRows, awol90's hireEvents). Measured live 2026-08-12: of
// 1,012 dated terminal exits in the trailing 12 months, 0 had a return stint
// on a person_group_id sibling row — reapplications reuse the employees row
// (new guard_code, old archived in previous_guard_codes), so per-employee
// matching loses nothing.
//
// The row basis is lostRows' per-guard dedup (latest terminal exit in the
// window per guard), so this reads as "% of LEAVERS", not "% of exits" — a
// guard with two full exit+return cycles inside one window counts once, on
// the later exit. Measured live: 1,012 exit events vs 1,011 leavers, so the
// two readings differ by one row today.
//
// 4. BACK-OUTS ARE NOT LEAVERS (isNeverStartedExit, owner ruling 2026-08-13).
//    A back-out never reported for duty, so a later stint isn't a "return" —
//    it's their first actual hire, and counting the back-out in the matured
//    denominator deflates the rate with exits that were never departures from
//    service. Every roll-up here skips them (they stay out of `total` too);
//    the profile chip (boomerangStint) likewise never presents a stint that
//    follows a back-out as a boomerang return.
import { daysBetween } from './intervals'
import { trailing12Months } from './flow'
import { TERMINAL_EXIT_REASONS, isNeverStartedExit, isUndatedExit } from './constants'
import type { BoomerangByReason, BoomerangBySubReason, BoomerangKpi, BoomerangPoint, EpisodeRow } from './types'

/** "Within 6 months" — 183 days (365.25 / 2, rounded up), compared inclusively:
 *  a return on day 183 counts, day 184 does not. */
export const BOOMERANG_WINDOW_DAYS = 183

/** guard id -> episode start dates (ascending), from `buildReturnStarts`. */
export type ReturnStarts = Map<string, string[]>

/**
 * Index episode starts per guard for the return lookup. Feed it the loader's
 * UNFILTERED `gainedEpisodes` — a leaver from one detachment who resurfaces at
 * any other site is still a boomerang, so the page's unit filter must never
 * narrow this side (it narrows only whose EXITS are counted). The loader has
 * already dropped `backfill_201` starts (paper history about an old stint,
 * not a return event). Future-dated starts (data-entry typos) are excluded
 * here, same as awol90's hireEvents.
 *
 * A start belonging to a BACK-OUT episode is excluded too (module note 4's
 * other direction): a guard who resigns for real and then accepts a new post
 * but never reports for duty did NOT return to service — counting that start
 * would put a green "Returned" pill (and a KPI return) on a second no-show.
 */
export function buildReturnStarts(gainedEpisodes: EpisodeRow[], today: string): ReturnStarts {
  const m = new Map<string, string[]>()
  for (const e of gainedEpisodes) {
    if (e.start_date == null || e.start_date > today) continue
    if (isNeverStartedExit(e.exit_reason)) continue
    const cur = m.get(e.employee_id)
    if (cur) cur.push(e.start_date)
    else m.set(e.employee_id, [e.start_date])
  }
  for (const arr of m.values()) arr.sort()
  return m
}

export type ReturnInfo = {
  /** Earliest episode start within the window, or null. */
  returnDate: string | null
  returned: boolean
  /** Full observation window elapsed — the exit is old enough to judge. */
  matured: boolean
}

/**
 * Classify ONE exit row. Per-row (not per-guard-map) on purpose: the page's
 * short window and the trailing-12-month KPI can dedup to DIFFERENT exits for
 * the same guard, and a guard-keyed cache would hand the short-window row the
 * other exit's verdict.
 *
 * The comparison is STRICTLY after the exit date: a one-day episode
 * (start == end) lands in both the gained and lost sets, and `>=` would let an
 * exit match its own start as a same-day "return". The cost is that a genuine
 * same-day rehire is unclassifiable — it is also indistinguishable from that
 * self-match in this data, so honesty and correctness agree.
 */
export function classifyReturn(
  row: { id: string; exitDate: string }, starts: ReturnStarts, today: string,
): ReturnInfo {
  // Starts are ascending, so the first one past the exit is the earliest —
  // and the earliest decides: if IT is outside the window, every later one is too.
  const after = (starts.get(row.id) ?? []).find(s => s > row.exitDate) ?? null
  const returned = after != null && daysBetween(row.exitDate, after) <= BOOMERANG_WINDOW_DAYS
  return {
    returnDate: returned ? after : null,
    returned,
    matured: daysBetween(row.exitDate, today) >= BOOMERANG_WINDOW_DAYS,
  }
}

/** Boomerang roll-up over already-scoped lost rows (see module notes).
 *  Back-outs are skipped — module note 4. */
export function boomerangKpi(
  rows: { id: string; exitDate: string; reason: string }[], starts: ReturnStarts, today: string,
): BoomerangKpi {
  let returned = 0
  let matured = 0
  let recent = 0
  let recentReturned = 0
  let counted = 0
  for (const r of rows) {
    if (isNeverStartedExit(r.reason)) continue
    counted += 1
    const c = classifyReturn(r, starts, today)
    if (c.matured) {
      matured += 1
      if (c.returned) returned += 1
    } else {
      recent += 1
      if (c.returned) recentReturned += 1
    }
  }
  return {
    // null (not 0) when nothing has matured — "no exit is old enough to judge"
    // is not "nobody comes back".
    pct: matured > 0 ? (returned / matured) * 100 : null,
    returned,
    matured,
    recent,
    recentReturned,
    total: counted,
    backouts: rows.length - counted,
  }
}

/**
 * Same roll-up bucketed by EXIT month over the trailing 12 months (oldest
 * first) — the KPI tile's sparkline. The most recent ~6 buckets are unmatured
 * by construction (`pct: null`), so the line simply stops where judgment
 * stops — no in-progress-month slice needed, unlike the early-attrition
 * sparkline. The boundary month (~6 months ago) rates only its matured
 * subset: partial, but honest.
 */
export function boomerangSeries(
  rows: { id: string; exitDate: string; reason: string }[], starts: ReturnStarts, today: string,
): BoomerangPoint[] {
  const months = trailing12Months(today)
  const byMonth = new Map<string, { id: string; exitDate: string; reason: string }[]>()
  for (const r of rows) {
    const k = r.exitDate.slice(0, 7)
    const cur = byMonth.get(k)
    if (cur) cur.push(r)
    else byMonth.set(k, [r])
  }
  return months.map(month => ({ month, ...boomerangKpi(byMonth.get(month) ?? [], starts, today) }))
}

/**
 * Same roll-up split by exit reason — "do AWOLs come back more than
 * resignations?", which matters because an AWOL returner enters the rehire-
 * clearance flow (lib/awol/rehire-flag.ts flags them on the profile and the
 * employees list) while a returning resignee is just a rehire.
 *
 * Sorted by observed returns descending (returned + recentReturned — the
 * question is "who comes back", so confirmed returns lead even while their
 * exits are unmatured), then by matured-exit count, then the reason key as a
 * deterministic tiebreak. Reasons with no exits at all are absent; a reason
 * with exits but no matured ones is kept with `pct: null` (unknowable, not
 * 0%). Deceased appearing with 0 returns is correct, not a bug. Back-outs get
 * no row (module note 4) — the host panel's coverage line names the exclusion.
 */
export function boomerangByReason(
  rows: { id: string; exitDate: string; reason: string }[], starts: ReturnStarts, today: string,
): BoomerangByReason[] {
  const byReason = new Map<string, { id: string; exitDate: string; reason: string }[]>()
  for (const r of rows) {
    if (isNeverStartedExit(r.reason)) continue
    const cur = byReason.get(r.reason)
    if (cur) cur.push(r)
    else byReason.set(r.reason, [r])
  }
  return [...byReason.entries()]
    .map(([reason, group]) => ({ reason, ...boomerangKpi(group, starts, today) }))
    .sort((a, b) =>
      (b.returned + b.recentReturned) - (a.returned + a.recentReturned)
      || b.matured - a.matured
      || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
}

/**
 * Same roll-up split by exit SUB-reason (pay/distance/…), over CAPTURED exits
 * only — "did the pay-dispute leavers come back once they saw the market?" is
 * the question this answers. Null sub-reasons are skipped, not bucketed: the
 * companion panel reports capture coverage separately, and a giant "not
 * captured" row would drown the real taxonomy while the field ramps up.
 * Same sort as boomerangByReason (observed returns → matured → key). Back-outs
 * get no row even when a sub-reason was captured (module note 4).
 */
export function boomerangBySubReason(
  rows: { id: string; exitDate: string; reason: string; subReason?: string | null }[],
  starts: ReturnStarts, today: string,
): BoomerangBySubReason[] {
  const bySub = new Map<string, { id: string; exitDate: string; reason: string }[]>()
  for (const r of rows) {
    if (r.subReason == null || isNeverStartedExit(r.reason)) continue
    const cur = bySub.get(r.subReason)
    if (cur) cur.push(r)
    else bySub.set(r.subReason, [r])
  }
  return [...bySub.entries()]
    .map(([subReason, group]) => ({ subReason, ...boomerangKpi(group, starts, today) }))
    .sort((a, b) =>
      (b.returned + b.recentReturned) - (a.returned + a.recentReturned)
      || b.matured - a.matured
      || (a.subReason < b.subReason ? -1 : a.subReason > b.subReason ? 1 : 0))
}

/** The chip payload for a profile whose CURRENT stint is a boomerang return. */
export type BoomerangStint = { exitDate: string; returnDate: string; reason: string }

/**
 * Profile-header nudge: is the viewed guard's current stint a within-6-months
 * return? Takes the profile's FULL episode list (loadEmployeeEpisodes — which
 * already joins person_group_id siblings, so a return recorded on a typo-pair
 * row still counts here, unlike the page KPI where it measured as absent).
 *
 * The current stint is the latest-starting OPEN episode (exit_reason null);
 * the exit it is judged against is the latest terminal close STRICTLY before
 * that start — same strict ordering as classifyReturn, so a one-day episode
 * can't pair with itself. Bulk-close placeholder exits are skipped (their
 * position in time is unknown — the C1 caveat), as is `unknown_legacy`
 * (closed, but not a terminal exit event). Null when the guard has no open
 * stint, no usable dates, or the gap exceeds the window.
 */
export function boomerangStint(
  episodes: {
    start_date: string | null; end_date: string | null
    exit_reason: string | null; source?: string | null
  }[],
): BoomerangStint | null {
  let currentStart: string | null = null
  for (const e of episodes) {
    if (e.exit_reason != null || e.start_date == null) continue
    if (currentStart == null || e.start_date > currentStart) currentStart = e.start_date
  }
  if (currentStart == null) return null
  let exit: { end: string; reason: string } | null = null
  for (const e of episodes) {
    if (e.exit_reason == null || e.end_date == null) continue
    if (!TERMINAL_EXIT_REASONS.includes(e.exit_reason)) continue
    // A back-out isn't a departure from service, so a stint after one is a
    // first hire, not a boomerang return (module note 4).
    if (isNeverStartedExit(e.exit_reason)) continue
    if (isUndatedExit(e)) continue
    if (e.end_date >= currentStart) continue
    if (exit == null || e.end_date > exit.end) exit = { end: e.end_date, reason: e.exit_reason }
  }
  if (exit == null || daysBetween(exit.end, currentStart) > BOOMERANG_WINDOW_DAYS) return null
  return { exitDate: exit.end, returnDate: currentStart, reason: exit.reason }
}

/** The two drillable populations the KPI tile reports. */
export type ReturnedFilter = 'yes' | 'no'

/** Human label per bucket — shared by the Lost-table chip and the tile's own
 *  drill links so the two can never drift (same contract as
 *  TENURE_FILTER_LABELS). */
export const RETURNED_FILTER_LABELS: Record<ReturnedFilter, string> = {
  yes: 'Returned ≤6 mo',
  no: 'No return in 6 mo',
}

/**
 * Canonicalise a `?returned=` param, or null when absent/unrecognised — a
 * stale or hand-typed value degrades to "no filter" rather than an empty
 * table, same posture as `?reason=` and `?tenure=`.
 */
export function resolveReturnedFilter(v: string | null | undefined): ReturnedFilter | null {
  return v === 'yes' || v === 'no' ? v : null
}

/**
 * Narrow already-window-scoped lost rows to one bucket. 'yes' includes
 * unmatured confirmed returns (a return already observed is a fact, whatever
 * the exit's age), so its row count reads returned + recentReturned — the
 * tile's sublabel spells both figures out. 'no' is matured-only: a recent
 * exit with no return yet is "too soon to say", not "didn't return", and
 * putting it here would quietly re-create the censoring bias the matured
 * denominator exists to avoid. Back-outs match NEITHER bucket (module note 4):
 * under an active filter they drop out, keeping the drilled table equal to the
 * population the tile counted.
 */
export function filterByReturned<T extends { id: string; exitDate: string; reason: string }>(
  rows: T[], filter: ReturnedFilter | null, starts: ReturnStarts, today: string,
): T[] {
  if (!filter) return rows
  return rows.filter(r => {
    if (isNeverStartedExit(r.reason)) return false
    const c = classifyReturn(r, starts, today)
    return filter === 'yes' ? c.returned : c.matured && !c.returned
  })
}
