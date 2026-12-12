// lib/experience/stats.ts
// Pure aggregate stats over facts: averages, medians, stock KPIs, at-risk sum.
import { OUT_STATUSES_AT_RISK } from './constants'
import { daysToYears, scopeDays, yearsBand } from './experience'
import type { ExperienceScope, GuardFact, StockKpis } from './types'

export function average(nums: number[]): number {
  if (nums.length === 0) return 0
  return nums.reduce((a, b) => a + b, 0) / nums.length
}

export function median(nums: number[]): number {
  if (nums.length === 0) return 0
  const sorted = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

/** Stock KPIs. Unknown-band guards are excluded from avg/median (reported as a count). */
export function stockKpis(facts: GuardFact[], scope: ExperienceScope): StockKpis {
  const countedYears: number[] = []
  let unknown = 0
  for (const f of facts) {
    const days = scopeDays(f, scope)
    if (yearsBand(days, f.hs) === 'unknown') { unknown++; continue }
    countedYears.push(daysToYears(days))
  }
  return {
    totalYears: countedYears.reduce((a, b) => a + b, 0),
    avgYears: average(countedYears),
    medianYears: median(countedYears),
    counted: countedYears.length,
    unknown,
  }
}

/** Total experience-years held by guards currently in at-risk (off-post) statuses. */
export function atRiskYears(facts: GuardFact[], scope: ExperienceScope): number {
  const atRisk = new Set(OUT_STATUSES_AT_RISK)
  return facts
    .filter(f => atRisk.has(f.st))
    .reduce((sum, f) => sum + daysToYears(scopeDays(f, scope)), 0)
}
