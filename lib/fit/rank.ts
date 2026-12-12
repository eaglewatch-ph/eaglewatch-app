import type { FitGuardCore, FitRankedSite, FitWeights } from './types'
import type { RankedPlacementSite } from '@/lib/placement/types'
import { fitScore } from './score'
import { commuteMinutesForKm } from './subscores'

export interface RankFitOptions {
  onlyNeed?: boolean
  onlyEligible?: boolean
  excludeDetachmentId?: string | null
  /**
   * Whether `site.distanceKm` is a real home-to-site distance and may feed the
   * score. When false (e.g. the origin is a current-detachment proxy because the
   * guard's home isn't geocoded yet), distance is treated as NO DATA — it drops
   * out of the weighted score and the remaining factors re-share. `distanceKm`
   * is still kept on the returned site for display + tiebreak ordering.
   * Defaults to true.
   */
  distanceCountsInScore?: boolean
  /** Guard's claim-calibrated personal speed (km/h) from personalSpeedKmh(),
   *  or null → the shared 15 km/h default inside commuteMinutesForKm(). */
  personalSpeedKmh?: number | null
}

export function rankFitSites(
  guard: FitGuardCore,
  sites: RankedPlacementSite[],
  weights: FitWeights,
  asOf: string,
  opts: RankFitOptions = {},
): FitRankedSite[] {
  const countDistance = opts.distanceCountsInScore !== false
  const speed = opts.personalSpeedKmh ?? null
  let out: FitRankedSite[] = sites.map((s) => ({
    ...s,
    fit: fitScore(
      guard,
      {
        distanceKm: countDistance ? s.distanceKm : null,
        // Same proxy rule as distance: a current-site-proxy origin means the km
        // isn't a real home distance, so the commute estimate is no-data too.
        // A cached road-routed minutes figure (when present) overrides the
        // km-based estimate — it's the real commute, not a heuristic.
        commuteMinutes: countDistance ? (s.routedMinutes ?? commuteMinutesForKm(s.distanceKm, speed)) : null,
        commuteCalibrated: countDistance && (s.routedMinutes != null || speed != null),
        screening: s.screening,
        need: s.need,
      },
      weights,
      asOf,
    ),
  }))
  if (opts.excludeDetachmentId) out = out.filter((s) => s.detachmentId !== opts.excludeDetachmentId)
  if (opts.onlyNeed) out = out.filter((s) => s.fit.hasNeed)
  if (opts.onlyEligible) out = out.filter((s) => s.fit.eligible)
  out.sort((a, b) => b.fit.overall - a.fit.overall || a.distanceKm - b.distanceKm)
  return out
}
