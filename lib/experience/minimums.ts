// lib/experience/minimums.ts
// Below-site-minimum + crew-average experience selectors. Pure (facts in, rows out).
import { daysToYears, scopeDays, yearsBand } from './experience'
import type { ExperienceBand, ExperienceScope, GuardFact } from './types'

/** True when a guard's total experience is strictly below a site minimum. null min => false. */
export function isBelowMinimum(totalYears: number, minYears: number | null): boolean {
  return minYears != null && totalYears < minYears
}

export type BelowMinimumRow = {
  id: string
  detachmentId: string
  totalYears: number
  minYears: number
  shortByYears: number
}

/**
 * Guards currently POSTED (status in `postedStatuses`) at a detachment that has a
 * minimum, whose total experience (in `scope`) is below it. Spec §6 uses scope 'all'
 * (include outside). Guards with no detachment, a detachment without a minimum, or a
 * non-posted status are excluded. Sorted most-short-first.
 */
export function guardsBelowMinimum(
  facts: GuardFact[],
  minByDetachment: Map<string, number>,
  scope: ExperienceScope,
  postedStatuses: ReadonlySet<string>,
): BelowMinimumRow[] {
  const rows: BelowMinimumRow[] = []
  for (const f of facts) {
    if (f.det == null) continue
    if (!postedStatuses.has(f.st)) continue
    const min = minByDetachment.get(f.det)
    if (min == null) continue
    const totalYears = daysToYears(scopeDays(f, scope))
    if (!isBelowMinimum(totalYears, min)) continue
    rows.push({ id: f.id, detachmentId: f.det, totalYears, minYears: min, shortByYears: min - totalYears })
  }
  return rows.sort((a, b) => b.shortByYears - a.shortByYears)
}

export type CrewExperience = { avgYears: number; crewSize: number; band: ExperienceBand }

/**
 * Average experience-years per detachment (crew avg) + the band of that average.
 * Guards with no detachment are skipped. Band uses a synthetic non-null start so a
 * detachment with a real crew never reads 'unknown' (avg is always placeable).
 */
export function crewExperienceByDetachment(
  facts: GuardFact[],
  scope: ExperienceScope,
): Map<string, CrewExperience> {
  const agg = new Map<string, { sumDays: number; n: number }>()
  for (const f of facts) {
    if (f.det == null) continue
    const cur = agg.get(f.det) ?? { sumDays: 0, n: 0 }
    cur.sumDays += scopeDays(f, scope)
    cur.n += 1
    agg.set(f.det, cur)
  }
  const out = new Map<string, CrewExperience>()
  for (const [det, { sumDays, n }] of agg) {
    const avgDays = sumDays / n
    out.set(det, { avgYears: daysToYears(avgDays), crewSize: n, band: yearsBand(avgDays, 'crew') })
  }
  return out
}
