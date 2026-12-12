// lib/accessibility/travel-stats.ts
//
// Statistics for the Travel Grades tab. Pure — derived from the SAME row set
// the table renders, so the page never issues a second query.

import { TRAVEL_GRADES, type TravelGrade } from './travel-bands'
import { isVerifiable, type VerificationState } from './travel-verify'
import { ADDRESS_FIX_CATEGORIES, type AddressFixCategory } from './address-fix'

/** Minimum graded guards before a detachment can appear on the leaderboard —
 *  keeps a single long-commute guard at a 2-man post off the top of the list. */
export const LEADERBOARD_MIN_GUARDS = 5

/** Rows on the leaderboard card. */
export const LEADERBOARD_SIZE = 5

/** The slice of a travel row the statistics actually need. */
export type TravelStatRow = {
  grade: TravelGrade | null
  effectiveMinutes: number | null
  verification: VerificationState
  detachmentId: string | null
  detachmentName: string | null
  transportModes: string[]
  computedSource: 'routed' | 'estimated' | null
  /** rooftop/range home + detachment coords — the routable-precise universe. */
  routablePrecise: boolean
  /** Worklist category; null/omitted = routable, not on the worklist. */
  addressFixCategory?: AddressFixCategory | null
}

export type GradeSlice = { grade: TravelGrade; count: number; pct: number }

export type LeaderboardEntry = {
  detachmentId: string
  detachmentName: string
  guardCount: number
  medianMinutes: number | null
  longSharePct: number
}

export type TransportSlice = {
  mode: string
  count: number
  bands: Record<TravelGrade, number>
}

export type TravelStats = {
  totalCount: number
  gradedCount: number
  ungradedCount: number
  flaggedCount: number
  /** Graded share of ALL rows, 0–100. */
  coveragePct: number
  /** Median effective one-way minutes among graded rows. */
  medianMinutes: number | null
  /** E+F share of graded rows, 0–100. */
  longCommutePct: number
  /** Consistent share of VERIFIABLE rows, 0–100. null when nothing verifiable. */
  agreementPct: number | null
  distribution: GradeSlice[]
  leaderboard: LeaderboardEntry[]
  transportMix: TransportSlice[]
  /** Rows whose commute is a cached Google road route. */
  routedCount: number
  /** Precise-home rows with both coordinates — the max routable population. */
  routablePreciseCount: number
  /** Address-fix worklist sizes, keyed by category. Sums to the blocked total. */
  addressFixCounts: Record<AddressFixCategory, number>
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function pct(part: number, whole: number): number {
  if (whole <= 0) return 0
  return Math.round((part / whole) * 100)
}

function emptyBands(): Record<TravelGrade, number> {
  return { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0 }
}

/**
 * Per-detachment commute aggregate over graded rows — EVERY detachment with at
 * least one graded guard, sorted worst-median first. The leaderboard is a
 * filtered/sliced view of this; the map lens and the long-commute anomaly rule
 * consume it unfiltered.
 */
export function aggregateTravelByDetachment(rows: TravelStatRow[]): LeaderboardEntry[] {
  const graded = rows.filter((r) => r.grade !== null)
  const byDetachment = new Map<string, { name: string; minutes: number[]; long: number; total: number }>()
  for (const r of graded) {
    if (!r.detachmentId) continue
    const entry = byDetachment.get(r.detachmentId)
      ?? { name: r.detachmentName ?? 'Unknown detachment', minutes: [], long: 0, total: 0 }
    entry.total += 1
    if (r.effectiveMinutes !== null && Number.isFinite(r.effectiveMinutes)) entry.minutes.push(r.effectiveMinutes)
    if (r.grade === 'E' || r.grade === 'F') entry.long += 1
    byDetachment.set(r.detachmentId, entry)
  }
  return Array.from(byDetachment.entries())
    .map(([detachmentId, e]) => ({
      detachmentId,
      detachmentName: e.name,
      guardCount: e.total,
      medianMinutes: median(e.minutes),
      longSharePct: pct(e.long, e.total),
    }))
    .sort((a, b) => (b.medianMinutes ?? -1) - (a.medianMinutes ?? -1))
}

export function deriveTravelStats(rows: TravelStatRow[]): TravelStats {
  const graded = rows.filter((r) => r.grade !== null)
  const gradedMinutes = graded
    .map((r) => r.effectiveMinutes)
    .filter((m): m is number => m !== null && Number.isFinite(m))

  const verifiable = rows.filter((r) => isVerifiable(r.verification))
  const consistent = verifiable.filter((r) => r.verification === 'consistent')

  // ---- distribution (all six bands always present, even at zero)
  const distribution: GradeSlice[] = TRAVEL_GRADES.map((grade) => {
    const count = graded.filter((r) => r.grade === grade).length
    return { grade, count, pct: pct(count, graded.length) }
  })

  // ---- leaderboard (filtered/sliced view of the full per-detachment aggregate)
  const leaderboard: LeaderboardEntry[] = aggregateTravelByDetachment(rows)
    .filter((e) => e.guardCount >= LEADERBOARD_MIN_GUARDS)
    .slice(0, LEADERBOARD_SIZE)

  // ---- transport mix (a row with two modes counts once under each)
  const byMode = new Map<string, TransportSlice>()
  for (const r of rows) {
    for (const mode of r.transportModes) {
      const slice = byMode.get(mode) ?? { mode, count: 0, bands: emptyBands() }
      slice.count += 1
      if (r.grade) slice.bands[r.grade] += 1
      byMode.set(mode, slice)
    }
  }
  const transportMix = Array.from(byMode.values()).sort((a, b) => b.count - a.count)

  const addressFixCounts = Object.fromEntries(
    ADDRESS_FIX_CATEGORIES.map((c) => [c, 0]),
  ) as Record<AddressFixCategory, number>
  for (const r of rows) {
    if (r.addressFixCategory) addressFixCounts[r.addressFixCategory] += 1
  }

  return {
    totalCount: rows.length,
    gradedCount: graded.length,
    ungradedCount: rows.length - graded.length,
    flaggedCount: rows.filter((r) => r.verification === 'flagged').length,
    coveragePct: pct(graded.length, rows.length),
    medianMinutes: median(gradedMinutes),
    longCommutePct: pct(graded.filter((r) => r.grade === 'E' || r.grade === 'F').length, graded.length),
    agreementPct: verifiable.length === 0 ? null : pct(consistent.length, verifiable.length),
    distribution,
    leaderboard,
    transportMix,
    routedCount: rows.filter((r) => r.computedSource === 'routed').length,
    routablePreciseCount: rows.filter((r) => r.routablePrecise).length,
    addressFixCounts,
  }
}
