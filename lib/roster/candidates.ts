import { fitScore } from '@/lib/fit/score'
import { commuteMinutesForKm } from '@/lib/fit/subscores'
import { screenEmployee } from '@/lib/screening/comparator'
import type { FitWeights } from '@/lib/fit/types'
import type { CandidateInput, RankTargetContext, RosterCandidate, CandidateGroup } from './types'

export function scoreCandidate(
  input: CandidateInput, ctx: RankTargetContext, weights: FitWeights, asOf: string,
): RosterCandidate {
  const screening = screenEmployee(input.guard, ctx.criteria, { asOf })
  const fit = fitScore(
    input.guard,
    {
      distanceKm: input.distanceCountsInScore ? input.distanceKm : null,
      // Same proxy rule as rankFitSites; no claim calibration here (roster
      // candidates' travel claims aren't loaded) — the shared default speed
      // keeps both fitScore consumers behaviorally aligned.
      commuteMinutes: input.distanceCountsInScore ? commuteMinutesForKm(input.distanceKm, null) : null,
      screening,
      need: ctx.need,
    },
    weights, asOf,
  )
  const { guard: _g, distanceCountsInScore: _d, ...rest } = input
  return { ...rest, fit, screening }
}

export function rankCandidates(
  inputs: CandidateInput[], ctx: RankTargetContext, weights: FitWeights, asOf: string,
): RosterCandidate[] {
  return inputs
    .map((i) => scoreCandidate(i, ctx, weights, asOf))
    .sort((a, b) =>
      b.fit.overall - a.fit.overall ||
      (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) ||
      a.fullName.localeCompare(b.fullName))
}

/**
 * Split ranked candidates by group. Keys are the `CandidateGroup` literals
 * (`available` / `transfer`, singular) — note the caller maps `.transfer` onto
 * the plural `RosterPlan.transfers` field.
 */
export function partitionByGroup(cands: RosterCandidate[]): Record<CandidateGroup, RosterCandidate[]> {
  return {
    available: cands.filter((c) => c.group === 'available'),
    transfer: cands.filter((c) => c.group === 'transfer'),
  }
}
