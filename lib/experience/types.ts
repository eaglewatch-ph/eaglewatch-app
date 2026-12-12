// lib/experience/types.ts
// Plain serializable data types (no functions) — safe across the RSC boundary.

/** 'ew' = within Eagle Watch only (default). 'all' = EW + outside. */
export type ExperienceScope = 'ew' | 'all'

/** Resolves a group (detachment or client) for a detachment id. Returns null to drop the row. */
export type GroupResolver = (detachmentId: string | null) => { id: string; label: string } | null

export type ExperienceBand = '<1y' | '1-3y' | '3-5y' | '5-10y' | '10y+' | 'unknown'

/** One compact per-guard fact from get_guard_experience_facts(). */
export type GuardFact = {
  id: string
  det: string | null
  st: string
  ew: number            // EW day-sum
  out: number           // outside day-sum
  hs: string | null     // effective earliest EW start (YYYY-MM-DD) or null => unknown band
  os: string | null     // current open-stint start (YYYY-MM-DD) or null
  lx: { d: string | null; r: string; det: string | null } | null  // last terminal exit
}

/** A window-scoped episode row from the trailing-12-month queries. */
export type EpisodeRow = {
  employee_id: string
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  detachment_id: string | null
  /** Exit sub-reason (pay/distance/…) stamped from the terminating movement
   *  by the episode-lifecycle trigger. Optional: only the LOST query selects
   *  it, and every episode closed before 2026-08 predates the field. */
  exit_sub_reason?: string | null
}

/** Half-open date interval [start, end], YYYY-MM-DD strings. */
export type Interval = { start: string; end: string }

export type BandCount = { band: ExperienceBand; count: number }

export type StockKpis = {
  totalYears: number
  avgYears: number
  medianYears: number
  counted: number        // guards with a usable start (excludes unknown)
  unknown: number
}

export type FlowKpis = {
  gainedYears: number
  lostYears: number
  netYears: number
  gainedCount: number
  lostCount: number
  rehireSharePct: number // % of gained years from rehires (0 when gainedYears == 0)
}

export type GainedRow = {
  id: string
  name: string
  code: string | null
  hireDate: string
  isRehire: boolean
  detachmentId: string | null
  detachment: string
  ewYears: number
  outsideYears: number
  totalYears: number
}

export type LostRow = {
  id: string
  name: string
  code: string | null
  exitDate: string
  reason: string
  detachmentId: string | null
  detachment: string
  /** Closing-stint length in years; null when the closing episode has no
   *  recorded start date (reseed/xls-import rows) — unknown, NOT zero.
   *  Counting unknowns as 0 once dragged the Jul-2026 exit-timing median
   *  to 0.0 (52 of 136 exits were undated xls_import episodes). */
  tenureAtExitYears: number | null
  totalYearsLost: number
  /** Canonical exit sub-reason key (lib/movements/labels.ts taxonomy), or
   *  null = not captured. Optional so structural row literals elsewhere
   *  (tests, narrowed consumers) don't all need the field. */
  subReason?: string | null
}

export type TrendPoint = { month: string; gained: number; lost: number; net: number }

/** Median tenure-at-exit (yrs) for guards who left in a given month; null = no
 *  exits that month (or none with a known stint length). `count` is ALL exits;
 *  `unknownCount` is the subset with no recorded stint start (excluded from
 *  the median, fixable via the backfill worklist); `backoutCount` is the
 *  back-outs (excluded permanently — they never started, so they have no
 *  tenure to measure). */
export type ExitTimingPoint = {
  month: string
  medianTenureYears: number | null
  count: number
  unknownCount: number
  backoutCount: number
}

/**
 * Early-attrition roll-up (lib/experience/early-attrition.ts). `pct` is
 * `early / dated`, NOT `early / total` — an exit whose closing episode has no
 * recorded start date can't be classified either way, so it sits in `undated`
 * and out of both sides of the ratio. `pct` is null when `dated` is 0 (nothing
 * classifiable — not "0% left early").
 */
export type EarlyAttritionKpi = {
  pct: number | null
  early: number      // dated exits under 90 days
  midEarly: number   // dated exits at 90-179 days
  dated: number      // exits with a known stint length (the denominator)
  undated: number    // exits with no recorded stint start (excluded entirely)
  backouts: number   // back-outs — never started, out of BOTH sides of the ratio
  total: number      // dated + undated + backouts
}

/** One trailing-12-month bucket of the above, keyed 'YYYY-MM'. */
export type EarlyAttritionPoint = EarlyAttritionKpi & { month: string }

/** The same roll-up for one terminal exit reason (the canonical episode
 *  `exit_reason` value, not its label). */
export type EarlyAttritionByReason = EarlyAttritionKpi & { reason: string }

/**
 * Boomerang roll-up (lib/experience/boomerang.ts). `pct` is
 * `returned / matured`, NOT `returned / total` — an exit younger than the
 * 183-day observation window can't be judged yet, so it sits in `recent` and
 * out of both sides of the ratio (`recentReturned` = the subset already back,
 * confirmed early but not yet rateable). `pct` is null when `matured` is 0
 * (nothing old enough to judge — not "nobody comes back").
 */
export type BoomerangKpi = {
  pct: number | null
  returned: number       // matured exits with a return within the window
  matured: number        // exits ≥183 days old (the denominator)
  recent: number         // exits still inside their observation window
  recentReturned: number // of `recent`, already back
  /** matured + recent (all dated, deduped leavers in scope). Back-outs are
   *  not leavers — never started — and sit outside every figure above. */
  total: number
  /** Rows skipped as back-outs (reported so the exclusion is visible). */
  backouts: number
}

/** One trailing-12-month bucket of the above, keyed 'YYYY-MM' by EXIT month. */
export type BoomerangPoint = BoomerangKpi & { month: string }

/** The same roll-up for one terminal exit reason (the canonical episode
 *  `exit_reason` value, not its label). */
export type BoomerangByReason = BoomerangKpi & { reason: string }

/** `count` = number of guards behind the years figure. */
export type ReasonYears = { reason: string; years: number; count: number }

/** Same roll-up keyed by the canonical exit SUB-reason (captured exits only —
 *  "not captured" is reported separately, never as a bucket). */
export type SubReasonYears = { subReason: string; years: number; count: number }

/** Boomerang roll-up for one exit sub-reason (captured exits only). */
export type BoomerangBySubReason = BoomerangKpi & { subReason: string }

export type LeaderRow = {
  detachmentId: string
  detachment: string
  crewSize: number
  avgYears: number
  bands: BandCount[]
}

export type LoserRow = { detachmentId: string; detachment: string; yearsLost: number; count: number }

export type MilestoneRow = {
  id: string
  name: string
  code: string | null
  detachment: string
  milestoneYears: number
  anniversaryDate: string
}

export type MilestoneAwardStatus = 'pending' | 'prepared' | 'awarded' | 'skipped'

/** One lifecycle transition stamp: when, who (resolved display name), note. */
export type AwardTransition = { at: string; by: string | null; note: string | null }

/** Milestone row + which trailing-12-month bucket it falls in and its
 *  lifecycle state (pending -> prepared -> awarded, plus skipped from
 *  pending or prepared). 'pending' means no row exists in
 *  experience_milestone_awards yet. */
export type MilestoneAwardRow = MilestoneRow & {
  monthKey: string                    // 'YYYY-MM' the anniversary falls in
  status: MilestoneAwardStatus        // 'pending' when no DB row exists
  awardId: string | null              // DB row id; null when pending
  prepared: AwardTransition | null
  awarded: AwardTransition | null
  skipped: AwardTransition | null
  /** Set on any row whose milestone landed inside a CLOSED terminal
   *  employment episode (see lib/experience/exited-milestones.ts) — lets the
   *  UI flag at a glance that the milestone belongs to someone who was no
   *  longer on the roster, and backs the "Exited only" worklist filter.
   *  Populated on reconstructed rows (from the episode they were derived
   *  from) and on synthetic rows (via `exitedContextLookup`, so the marking
   *  survives being actioned). Always absent on computed rows — those are
   *  drawn from the ACTIVE workforce by construction. */
  exited?: { date: string; reason: string } | null
}

/** One employee's own milestone-award record — the "Service awards" card on
 *  the profile Employment tab. Lean sibling of MilestoneAwardRow: no name/
 *  code/detachment (the profile already knows its own subject), and only
 *  ACTIONED milestones appear (a 'pending' milestone has no DB row, so it
 *  never surfaces here — same "row exists only once actioned" rule as the
 *  worklist). `latest` is whichever transition matches `status` (prepared /
 *  awarded / skipped) — the same "current stamp" the worklist's Stamp column
 *  shows per tab. */
export type ServiceAwardRow = {
  id: string             // experience_milestone_awards.id
  milestoneYears: number
  anniversaryDate: string
  status: MilestoneAwardStatus
  latest: AwardTransition | null
}
