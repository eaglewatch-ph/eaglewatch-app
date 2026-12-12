// lib/experience/experience.ts
// Pure helpers over per-guard day-sums (facts): scope selection, days->years, banding.
import { BANDS, BAND_UPPER_DAYS, DAYS_PER_YEAR } from './constants'
import type { BandCount, ExperienceBand, ExperienceScope, GuardFact } from './types'

/** Days in scope: EW-only, or EW + outside. */
export function scopeDays(fact: GuardFact, scope: ExperienceScope): number {
  return fact.ew + (scope === 'all' ? fact.out : 0)
}

export function daysToYears(days: number): number {
  return days / DAYS_PER_YEAR
}

/**
 * Band for a day-sum. `hasStart` is the effective earliest start (fact.hs);
 * a null start means we can't place the guard => 'unknown'.
 */
export function yearsBand(days: number, hasStart: string | null): ExperienceBand {
  if (hasStart == null) return 'unknown'
  for (const { band, upperDays } of BAND_UPPER_DAYS) {
    if (days < upperDays) return band
  }
  return '10y+'
}

/** Count guards per band (fixed BANDS order) for the given scope. */
export function bandCounts(facts: GuardFact[], scope: ExperienceScope): BandCount[] {
  const counts = new Map<ExperienceBand, number>(BANDS.map(b => [b, 0]))
  for (const f of facts) {
    const band = yearsBand(scopeDays(f, scope), f.hs)
    counts.set(band, (counts.get(band) ?? 0) + 1)
  }
  return BANDS.map(band => ({ band, count: counts.get(band) ?? 0 }))
}
