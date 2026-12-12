// lib/doc201/funnel.ts
// Pure adoption-funnel math for guard self-service (spec: 2026-08-06 funnel
// instrumentation, backlog #18). Unit = EMPLOYEE, deduped across linked
// accounts (aliasMatchOr invariant). All windows are PHT date strings,
// half-open [start, end). No server imports — the loader lives in
// app/dashboard/admin/deployment/expiring-files/renewals/funnel-queries.ts.
import { addDaysPHT, diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'

export const FUNNEL_CYCLE_DAYS = 14
export const ACTIVE_LOOKBACK_DAYS = 14
export const VERDICT_MIN_SELF_SUBMISSIONS = 10
export const VERDICT_MIN_READ_RATE = 0.3
export const REJECT_REASONS_WINDOW_DAYS = 90
export const REJECT_REASONS_TOP_N = 6
export const WEEKLY_SPLIT_WEEKS = 8

export type FunnelEmployee = { employeeId: string; userIds: string[]; lastSeenAt: string | null }
export type FunnelNudgeRow = { recipientId: string; createdAt: string; readAt: string | null }
export type FunnelPageView = { userId: string; viewDate: string }
export type FunnelSubmission = {
  employeeId: string; submittedBy: string | null; submittedAt: string
  status: string; rejectedReason: string | null
}

export type CycleWindow = { index: number; startDate: string; endDate: string }
export type StageSplit = { active: number; dormant: number }
export type CycleFunnel = {
  window: CycleWindow
  nudged: StageSplit; read: StageSplit; visited: StageSplit
  submitted: StageSplit; approved: StageSplit
  organicVisitors: number
  selfSubmissionCount: number
  /** Interpolated median of nudge->first-SUBSEQUENT-self-submission lag, in
   *  days, over employees who submitted on/after their own firstNudgeDate.
   *  `null` when no employee has a qualifying lag sample. */
  lagDaysMedian: number | null
  /** Nearest-rank p90 of the same lag distribution. `null` under the same
   *  condition as `lagDaysMedian`. */
  lagDaysP90: number | null
}

/** Every 14-day window from the first firing through the one containing `today`. */
export function cycleWindows(firstFiringDate: string, today: string): CycleWindow[] {
  const out: CycleWindow[] = []
  let start = firstFiringDate
  let index = 1
  while (diffDaysPHT(start, today) >= 0) {
    out.push({ index, startDate: start, endDate: addDaysPHT(start, FUNNEL_CYCLE_DAYS) })
    start = addDaysPHT(start, FUNNEL_CYCLE_DAYS)
    index += 1
  }
  return out
}

const inWindow = (phtDate: string, w: CycleWindow): boolean =>
  diffDaysPHT(w.startDate, phtDate) >= 0 && diffDaysPHT(phtDate, w.endDate) > 0

/** PHT date on which `guard_page_views` recording actually WORKED in production.
 *
 *  Note "worked", not "deployed" — those turned out to be four days apart. The
 *  table and the `recordGuardPageView` call shipped together in PR #781, which
 *  merged at 15:48 PHT on 2026-08-07 (already eight hours after that morning's
 *  08:03 expiry-nudge firing of 526 nudges, day one of cycle 1). But the
 *  recorder used `.upsert(…, { ignoreDuplicates: true })`, and PostgREST
 *  implements every upsert as `INSERT … ON CONFLICT`, which Postgres gates on
 *  the table's SELECT policy — granted to admins only. So the write 403'd for
 *  every guard while succeeding for the admin who smoke-tested it, and the
 *  table held nothing but two admin rows across 156 nudge reads and 416 guard
 *  sign-ins. PR #794 replaced it with a plain INSERT and merged 18:04 PHT on
 *  2026-08-11; the first genuine guard view landed the same day.
 *
 *  So cycles opening on or before 2026-08-11 have a `visited` stage that is a
 *  floor, not a measurement — and for 08-07 → 08-11 the floor is effectively
 *  zero, not merely low.
 *
 *  Deliberately a constant rather than `min(view_date)` off the table: the only
 *  rows predating the fix are admin smoke views, so a data-derived minimum
 *  reads as "recording was already live before cycle 1" and would suppress this
 *  disclosure precisely when it is needed. This is a deploy fact, not a data
 *  fact — which is exactly why it had to be corrected by hand when the deploy
 *  turned out to have been inert.
 *
 *  Nothing after 2026-08-11 is affected. */
export const VISITS_RECORDED_FROM = '2026-08-11'

/** True when `w` opens on or before the day page-view recording went live, so
 *  its `visited` stage undercounts and the UI must say so. Later cycles are
 *  fully instrumented and return false. */
export function visitsUnderstated(w: CycleWindow, recordedFrom: string = VISITS_RECORDED_FROM): boolean {
  return diffDaysPHT(w.startDate, recordedFrom) >= 0
}

/** Nearest-rank percentile (0 < p <= 1) over an ascending-sorted array. Used
 *  for p90 — nearest-rank is the conventional choice for a tail statistic and
 *  doesn't imply false precision. NOT used for the median (see `median`
 *  below), which interpolates so it isn't biased low for a non-technical
 *  owner reading the number. */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

/** Conventional interpolated median (average of the two middle values for an
 *  even-length array) over an ascending-sorted array. Rounded to 1 decimal
 *  place so it never renders as `2.4999999999999996` in the admin panel. */
function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  return Math.round(value * 10) / 10
}

export function buildCycleFunnel(input: {
  window: CycleWindow
  employees: FunnelEmployee[]
  nudges: FunnelNudgeRow[]
  pageViews: FunnelPageView[]
  submissions: FunnelSubmission[]
}): CycleFunnel {
  const { window: w, employees, nudges, pageViews, submissions } = input
  const empByUserId = new Map<string, FunnelEmployee>()
  for (const e of employees) for (const uid of e.userIds) empByUserId.set(uid, e)

  const activeCutoff = addDaysPHT(w.startDate, -ACTIVE_LOOKBACK_DAYS)
  const isActive = (e: FunnelEmployee): boolean =>
    e.lastSeenAt != null && diffDaysPHT(activeCutoff, phtDateOf(e.lastSeenAt)) >= 0

  // Nudged/read: dedupe per employee; ANY linked row read counts (read_at may
  // land after cycle end — it still means "read the nudge sent this cycle").
  const nudged = new Map<string, { emp: FunnelEmployee; read: boolean; firstNudgeDate: string }>()
  for (const n of nudges) {
    const emp = empByUserId.get(n.recipientId)
    if (!emp) continue
    const d = phtDateOf(n.createdAt)
    if (!inWindow(d, w)) continue
    const cur = nudged.get(emp.employeeId)
    if (!cur) nudged.set(emp.employeeId, { emp, read: n.readAt != null, firstNudgeDate: d })
    else {
      cur.read = cur.read || n.readAt != null
      if (diffDaysPHT(d, cur.firstNudgeDate) > 0) cur.firstNudgeDate = d
    }
  }

  const visitedEmp = new Set<string>()
  const organic = new Set<string>()
  for (const v of pageViews) {
    if (!inWindow(v.viewDate, w)) continue
    const emp = empByUserId.get(v.userId)
    if (!emp) continue
    organic.add(emp.employeeId)
    if (nudged.has(emp.employeeId)) visitedEmp.add(emp.employeeId)
  }

  // Self-submissions in window. selfSubmissionCount is PROGRAM-level (all self
  // rows in window, nudged or not) — it feeds the verdict; the Submitted stage
  // is nudged-only (funnel conversion).
  let selfSubmissionCount = 0
  const firstSelfSubmitByEmp = new Map<string, string>()
  // Earliest self-submission date on/after that employee's firstNudgeDate —
  // used ONLY for the nudge->submit LAG metric. A self-submission filed
  // BEFORE the nudge (e.g. the employee had already filed something earlier
  // this cycle before their documents entered the expiry window) is not
  // "subsequent" to the nudge: it must not produce a negative lag, and must
  // not silently drop the employee from the lag distribution — it simply
  // contributes no lag sample unless a later, qualifying submission exists.
  const firstSubsequentSelfSubmitByEmp = new Map<string, string>()
  const approvedEmp = new Set<string>()
  for (const s of submissions) {
    const emp = empByUserId.get(s.submittedBy ?? '')
    const isSelf = emp != null && emp.employeeId === s.employeeId
    if (!isSelf) continue
    const d = phtDateOf(s.submittedAt)
    if (!inWindow(d, w)) continue
    selfSubmissionCount += 1
    const cur = firstSelfSubmitByEmp.get(s.employeeId)
    if (!cur || diffDaysPHT(d, cur) > 0) firstSelfSubmitByEmp.set(s.employeeId, d)

    // Safe to read here: the nudges loop above has already finalized every
    // employee's firstNudgeDate before this submissions loop runs.
    const nudgeEntry = nudged.get(s.employeeId)
    if (nudgeEntry && diffDaysPHT(nudgeEntry.firstNudgeDate, d) >= 0) {
      const curSubsequent = firstSubsequentSelfSubmitByEmp.get(s.employeeId)
      if (!curSubsequent || diffDaysPHT(d, curSubsequent) > 0) {
        firstSubsequentSelfSubmitByEmp.set(s.employeeId, d)
      }
    }
    if (s.status === 'approved') approvedEmp.add(s.employeeId)
  }

  const split = (ids: Iterable<string>): StageSplit => {
    const out = { active: 0, dormant: 0 }
    for (const id of ids) {
      const entry = nudged.get(id)
      if (!entry) continue
      if (isActive(entry.emp)) out.active += 1
      else out.dormant += 1
    }
    return out
  }

  const readIds = [...nudged.entries()].filter(([, v]) => v.read).map(([id]) => id)
  const submittedIds = [...firstSelfSubmitByEmp.keys()].filter((id) => nudged.has(id))
  const approvedIds = [...approvedEmp].filter((id) => nudged.has(id))

  // Lag sample per employee = firstNudgeDate -> firstSubsequentSelfSubmitByEmp.
  // Non-negative by construction (the map only ever holds dates on/after the
  // nudge), so no defensive `>= 0` filter is needed to keep this correct.
  const lags = [...firstSubsequentSelfSubmitByEmp.entries()]
    .map(([id, d]) => diffDaysPHT(nudged.get(id)!.firstNudgeDate, d))
    .sort((a, b) => a - b)

  return {
    window: w,
    nudged: split(nudged.keys()),
    read: split(readIds),
    visited: split(visitedEmp),
    submitted: split(submittedIds),
    approved: split(approvedIds),
    organicVisitors: organic.size,
    selfSubmissionCount,
    lagDaysMedian: median(lags),
    lagDaysP90: percentile(lags, 0.9),
  }
}

export type FunnelVerdict =
  | { kind: 'insufficient_data'; verdictDate: string }
  | { kind: 'no_nudges'; cycleIndex: number }
  | { kind: 'reach_bottleneck'; cycleIndex: number; selfSubmissions: number; readRate: number }
  | { kind: 'healthy'; cycleIndex: number; selfSubmissions: number; readRate: number }

/** Judges the most recent COMPLETE cycle (endDate <= today). A cycle where
 *  zero nudges went out (e.g. the expiry-nudge cron didn't fire) is reported
 *  as `no_nudges` rather than `reach_bottleneck` — a delivery failure is a
 *  different, more urgent problem than "guards aren't reading/reachable",
 *  and must not be misdiagnosed as one just because a 0-nudge cycle also
 *  trips both threshold checks. */
export function decideFunnelVerdict(cycles: CycleFunnel[], today: string): FunnelVerdict {
  const complete = cycles.filter((c) => diffDaysPHT(c.window.endDate, today) >= 0)
  if (complete.length === 0) {
    const verdictDate = cycles[0]?.window.endDate ?? today
    return { kind: 'insufficient_data', verdictDate }
  }
  const c = complete[complete.length - 1]
  const nudgedTotal = c.nudged.active + c.nudged.dormant
  if (nudgedTotal === 0) {
    return { kind: 'no_nudges', cycleIndex: c.window.index }
  }
  const readTotal = c.read.active + c.read.dormant
  const readRate = readTotal / nudgedTotal
  if (c.selfSubmissionCount < VERDICT_MIN_SELF_SUBMISSIONS && readRate < VERDICT_MIN_READ_RATE) {
    return { kind: 'reach_bottleneck', cycleIndex: c.window.index, selfSubmissions: c.selfSubmissionCount, readRate }
  }
  return { kind: 'healthy', cycleIndex: c.window.index, selfSubmissions: c.selfSubmissionCount, readRate }
}

export type WeeklySplit = { weekStart: string; self: number; supervisor: number }

/** Last `weeks` 7-day buckets ending at (and including) today, oldest first. */
export function weeklySubmissionSplit(
  subs: Array<{ submittedAt: string; self: boolean }>,
  today: string,
  weeks: number = WEEKLY_SPLIT_WEEKS,
): WeeklySplit[] {
  const out: WeeklySplit[] = []
  for (let i = weeks - 1; i >= 0; i--) {
    out.push({ weekStart: addDaysPHT(today, -(i * 7 + 6)), self: 0, supervisor: 0 })
  }
  for (const s of subs) {
    const d = phtDateOf(s.submittedAt)
    for (let i = out.length - 1; i >= 0; i--) {
      if (diffDaysPHT(out[i].weekStart, d) >= 0) {
        if (diffDaysPHT(out[i].weekStart, d) < 7) {
          if (s.self) out[i].self += 1
          else out[i].supervisor += 1
        }
        break
      }
    }
  }
  return out
}

/** Below this share of reachable guards, provisioning — not engagement — is
 *  the ceiling on the whole programme, and the funnel below is a view of a
 *  minority slice. */
export const COVERAGE_MIN_REACHABLE_RATE = 0.8

/** One row per guard who currently needs a renewal, regardless of whether
 *  they can be reached. `userIds` empty ⇒ no portal account at all. */
export type CoverageInput = { employeeId: string; userIds: string[]; lastSeenAt: string | null }

export type FunnelCoverage = {
  needingRenewal: number
  reachable: number       // >= 1 linked portal account
  noAccount: number       // userIds empty — cannot ever be nudged
  neverSignedIn: number   // has an account, lastSeenAt null
  dormant: number         // has signed in, but not within ACTIVE_LOOKBACK_DAYS
  active: number          // signed in within ACTIVE_LOOKBACK_DAYS
}

export type CoverageVerdict =
  | { kind: 'coverage_ok'; reachRate: number }
  | { kind: 'provisioning_bottleneck'; reachRate: number; noAccount: number; needingRenewal: number }

/** Standing-population coverage as of `today` — every guard who currently
 *  needs a renewal, split by whether they can ever be reached at all. This
 *  is the denominator the funnel itself omits (the funnel's "Nudged" stage
 *  only ever sees guards who already have a portal account). */
export function summarizeCoverage(rows: CoverageInput[], today: string): FunnelCoverage {
  const c: FunnelCoverage = {
    needingRenewal: rows.length, reachable: 0, noAccount: 0, neverSignedIn: 0, dormant: 0, active: 0,
  }
  const cutoff = addDaysPHT(today, -ACTIVE_LOOKBACK_DAYS)
  for (const r of rows) {
    if (r.userIds.length === 0) {
      c.noAccount += 1
      continue
    }
    c.reachable += 1
    if (r.lastSeenAt == null) {
      c.neverSignedIn += 1
      continue
    }
    if (diffDaysPHT(cutoff, phtDateOf(r.lastSeenAt)) >= 0) c.active += 1
    else c.dormant += 1
  }
  return c
}

/** `< COVERAGE_MIN_REACHABLE_RATE` reachable ⇒ provisioning bottleneck. An
 *  empty programme (nobody needs a renewal) is defined as `coverage_ok` —
 *  there is nothing to provision for, so it is not a failure. */
export function decideCoverageVerdict(c: FunnelCoverage): CoverageVerdict {
  const reachRate = c.needingRenewal === 0 ? 1 : c.reachable / c.needingRenewal
  if (reachRate < COVERAGE_MIN_REACHABLE_RATE) {
    return { kind: 'provisioning_bottleneck', reachRate, noAccount: c.noAccount, needingRenewal: c.needingRenewal }
  }
  return { kind: 'coverage_ok', reachRate }
}

export type RejectReason = { reason: string; count: number }

/** Rejected SELF submissions in the last 90 days, top 6 reasons + Other. */
export function rejectReasonDistribution(
  subs: Array<{ status: string; rejectedReason: string | null; self: boolean; decidedAt: string | null }>,
  today: string,
): RejectReason[] {
  const cutoff = addDaysPHT(today, -REJECT_REASONS_WINDOW_DAYS)
  const counts = new Map<string, number>()
  for (const s of subs) {
    if (s.status !== 'rejected' || !s.self || !s.decidedAt) continue
    if (diffDaysPHT(cutoff, phtDateOf(s.decidedAt)) < 0) continue
    const reason = (s.rejectedReason ?? '').trim() || '(no reason recorded)'
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const top = sorted.slice(0, REJECT_REASONS_TOP_N).map(([reason, count]) => ({ reason, count }))
  const rest = sorted.slice(REJECT_REASONS_TOP_N).reduce((acc, [, c]) => acc + c, 0)
  if (rest > 0) top.push({ reason: 'Other', count: rest })
  return top
}
