import type { FitGuardCore, FitResult, FitSubscore, FitWeights, NeedResult } from './types'
import type { ScreeningResult } from '@/lib/screening/types'
import { buildSubscores } from './subscores'

// Weights are baked into each FitSubscore.weight at buildSubscores time; this
// renormalizes the overall over the factors that have data (non-null value).
export function weightedFit(subscores: FitSubscore[]): number {
  let wSum = 0
  let vSum = 0
  for (const s of subscores) {
    if (s.value == null) continue
    wSum += s.weight
    vSum += s.weight * s.value
  }
  if (wSum === 0) return 0
  return Math.round(vSum / wSum)
}

export interface FitSiteFacts {
  distanceKm: number | null
  /** Estimated commute minutes to this site (personal-speed calibrated when
   *  possible). Optional: absent/undefined = null = factor drops out. */
  commuteMinutes?: number | null
  commuteCalibrated?: boolean
  screening: ScreeningResult | null
  need: NeedResult
}

export function fitScore(
  guard: FitGuardCore,
  site: FitSiteFacts,
  weights: FitWeights,
  asOf: string,
): FitResult {
  const subscores = buildSubscores(
    {
      distanceKm: site.distanceKm,
      commuteMinutes: site.commuteMinutes ?? null,
      commuteCalibrated: site.commuteCalibrated ?? false,
      startDate: guard.startDate,
      signals: guard.signals,
      asOf,
    },
    weights,
  )
  const overall = weightedFit(subscores)
  const eligible = site.screening == null ? true : site.screening.pass
  return {
    overall,
    subscores,
    screening: site.screening,
    hasNeed: site.need.need > 0,
    eligible,
  }
}
