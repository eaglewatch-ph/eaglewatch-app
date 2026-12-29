// lib/training/coverage.ts
// Pure coverage math for the Training Dashboard coverage panel. Same shape as
// lib/doc201/funnel.ts's summarizeCoverage/decideCoverageVerdict pair, for the
// same reason: the queue below only ever shows people who ALREADY have an
// enrollment row, so it structurally cannot show you who is outside it. This
// module supplies that missing denominator.
//
// No server imports — the loader lives in lib/training/coverage-queries.ts.

/** Below this share of targeted employees reachable, provisioning (not
 *  engagement) is the ceiling on the whole programme. Matches
 *  COVERAGE_MIN_REACHABLE_RATE in lib/doc201/funnel.ts. */
export const COVERAGE_MIN_REACHABLE_RATE = 0.8
/** Below this share of REACHABLE employees fully enrolled, the resolver isn't
 *  reaching people — they have accounts but no enrollment rows. */
export const COVERAGE_MIN_ENROLLED_RATE = 0.8
/** Below this share of ENROLLED employees with any activity, the content or the
 *  prompt to start it is the problem, not provisioning. */
export const COVERAGE_MIN_STARTED_RATE = 0.5

export interface CoverageMember {
  employeeId: string
  hasAccount: boolean
  enrolled: boolean
  started: boolean
  complete: boolean
}

export interface TrackCoverage {
  curriculumId: string
  curriculumName: string
  isDefault: boolean
  targeted: number
  reachable: number
  noAccount: number
  enrolled: number
  started: number
  complete: number
}

/** One track's standing population, stage by stage. Stages are independent
 *  counts (not nested subsets) so a data anomaly — e.g. an enrollment row for
 *  someone with no account, which the sweep's reachability scope should
 *  prevent — shows up as an inconsistency rather than being silently absorbed. */
export function summarizeTrackCoverage(
  curriculum: { curriculumId: string; curriculumName: string; isDefault: boolean },
  members: CoverageMember[],
): TrackCoverage {
  const t: TrackCoverage = {
    ...curriculum,
    targeted: members.length, reachable: 0, noAccount: 0, enrolled: 0, started: 0, complete: 0,
  }
  for (const m of members) {
    if (m.hasAccount) t.reachable += 1
    else t.noAccount += 1
    if (m.enrolled) t.enrolled += 1
    if (m.started) t.started += 1
    if (m.complete) t.complete += 1
  }
  return t
}

export interface OverallMember {
  employeeId: string
  hasAccount: boolean
  /** how many active curricula target this employee */
  targetedCount: number
  enrolledCount: number
  startedCount: number
  completeCount: number
}

export interface OverallCoverage {
  targeted: number
  reachable: number
  noAccount: number
  /** enrolled in EVERY track targeting them */
  fullyEnrolled: number
  /** enrolled in some but not all */
  partiallyEnrolled: number
  /** enrolled in none of them */
  notEnrolled: number
  /** the part of `notEnrolled` with an account: an enrollment could reach them today */
  reachableNotEnrolled: number
  /** any activity on any targeted track */
  started: number
  /** required work done on every targeted track */
  allComplete: number
}

/** Programme-wide totals with one row PER EMPLOYEE. Summing the per-track
 *  TrackCoverage figures instead would double-count everyone targeted by more
 *  than one track — which, given the default curriculum targets all, is
 *  everybody. */
export function summarizeOverallCoverage(members: OverallMember[]): OverallCoverage {
  const c: OverallCoverage = {
    targeted: 0, reachable: 0, noAccount: 0,
    fullyEnrolled: 0, partiallyEnrolled: 0, notEnrolled: 0, reachableNotEnrolled: 0,
    started: 0, allComplete: 0,
  }
  for (const m of members) {
    if (m.targetedCount === 0) continue
    c.targeted += 1
    if (m.hasAccount) c.reachable += 1
    else c.noAccount += 1
    if (m.enrolledCount === 0) {
      c.notEnrolled += 1
      if (m.hasAccount) c.reachableNotEnrolled += 1
    } else if (m.enrolledCount >= m.targetedCount) c.fullyEnrolled += 1
    else c.partiallyEnrolled += 1
    if (m.startedCount > 0) c.started += 1
    if (m.completeCount >= m.targetedCount) c.allComplete += 1
  }
  return c
}

export type TrainingCoverageVerdict =
  | { kind: 'healthy'; reachRate: number; enrolledRate: number; startedRate: number }
  | { kind: 'provisioning_bottleneck'; reachRate: number; noAccount: number; targeted: number }
  | { kind: 'activation_bottleneck'; enrolledRate: number; notEnrolled: number; reachable: number }
  | { kind: 'engagement_bottleneck'; startedRate: number; started: number; enrolled: number }

/** Names the BINDING constraint, checked outermost-first: you cannot enrol
 *  someone who has no account, and you cannot get activity from someone who
 *  isn't enrolled. Reporting a lower-stage problem while an upper stage is
 *  broken would send an owner to polish content for a minority slice. */
export function decideTrainingCoverageVerdict(c: OverallCoverage): TrainingCoverageVerdict {
  const reachRate = c.targeted === 0 ? 1 : c.reachable / c.targeted
  if (reachRate < COVERAGE_MIN_REACHABLE_RATE) {
    return { kind: 'provisioning_bottleneck', reachRate, noAccount: c.noAccount, targeted: c.targeted }
  }
  const enrolledRate = c.reachable === 0 ? 1 : c.fullyEnrolled / c.reachable
  if (enrolledRate < COVERAGE_MIN_ENROLLED_RATE) {
    return { kind: 'activation_bottleneck', enrolledRate, notEnrolled: c.notEnrolled, reachable: c.reachable }
  }
  const enrolled = c.fullyEnrolled + c.partiallyEnrolled
  const startedRate = enrolled === 0 ? 1 : c.started / enrolled
  if (startedRate < COVERAGE_MIN_STARTED_RATE) {
    return { kind: 'engagement_bottleneck', startedRate, started: c.started, enrolled }
  }
  return { kind: 'healthy', reachRate, enrolledRate, startedRate }
}
