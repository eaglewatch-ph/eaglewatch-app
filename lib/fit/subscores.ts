import type { FitSubscore, FitWeights, GuardSignals } from './types'
import { FACTOR_LABELS } from './weights'
import { EFFECTIVE_SPEED_KMH, formatMinutes } from '@/lib/accessibility/travel-bands'

export const MAX_USEFUL_KM = 40        // distance >= 40 km → 0 (Metro-Manila scale)
export const TENURE_FULL_MONTHS = 60   // 5 years of service → full tenure score
export const EXPERIENCE_FULL_MONTHS = 120 // 10 yrs security-industry experience → full
export const MAX_USEFUL_COMMUTE_MINUTES = 240 // ≥ 4h one-way (band F territory) → 0

/**
 * Personal effective speed calibrated from the guard's own claimed travel time
 * to their CURRENT site (claims fold in transit reality haversine can't see).
 * Clamped to [5, 60] km/h so a junk claim can't produce absurd estimates; null
 * under 0.5 km (division noise) or without both inputs.
 */
export function personalSpeedKmh(kmToCurrentSite: number | null, claimedMinutes: number | null): number | null {
  if (kmToCurrentSite == null || claimedMinutes == null) return null
  if (!Number.isFinite(kmToCurrentSite) || kmToCurrentSite < 0.5) return null
  if (!Number.isFinite(claimedMinutes) || claimedMinutes <= 0) return null
  return Math.min(60, Math.max(5, kmToCurrentSite / (claimedMinutes / 60)))
}

/** km → estimated one-way minutes at the personal speed, falling back to the
 *  same 15 km/h heuristic the Travel Grades computed estimate uses. */
export function commuteMinutesForKm(km: number | null, speedKmh: number | null): number | null {
  if (km == null || !Number.isFinite(km) || km < 0) return null
  return Math.round((km / (speedKmh ?? EFFECTIVE_SPEED_KMH)) * 60)
}

export function commuteSubscore(minutes: number | null): number | null {
  if (minutes == null || !Number.isFinite(minutes)) return null
  if (minutes <= 0) return 100
  if (minutes >= MAX_USEFUL_COMMUTE_MINUTES) return 0
  return Math.round(100 * (1 - minutes / MAX_USEFUL_COMMUTE_MINUTES))
}

export function experienceSubscore(months: number | null): number | null {
  if (months == null || !Number.isFinite(months)) return null
  const capped = Math.min(Math.max(months, 0), EXPERIENCE_FULL_MONTHS)
  return Math.round((100 * capped) / EXPERIENCE_FULL_MONTHS)
}

const DISCIPLINE_PER_CASE = 12
const DISCIPLINE_PER_PENALTY_DAY = 3
const ATTENDANCE_PER_VIOLATION = 8

export function distanceSubscore(km: number | null): number | null {
  if (km == null || !Number.isFinite(km)) return null
  if (km <= 0) return 100
  if (km >= MAX_USEFUL_KM) return 0
  return Math.round(100 * (1 - km / MAX_USEFUL_KM))
}

export function tenureSubscore(months: number | null): number | null {
  if (months == null || !Number.isFinite(months)) return null
  const capped = Math.min(Math.max(months, 0), TENURE_FULL_MONTHS)
  return Math.round((100 * capped) / TENURE_FULL_MONTHS)
}

export function disciplineSubscore(caseCount: number, penaltyDays: number): number {
  const penalty = caseCount * DISCIPLINE_PER_CASE + penaltyDays * DISCIPLINE_PER_PENALTY_DAY
  return Math.max(0, 100 - penalty)
}

export function attendanceSubscore(violationCount: number): number {
  return Math.max(0, 100 - violationCount * ATTENDANCE_PER_VIOLATION)
}

export function trainingSubscore(t: GuardSignals['training']): number | null {
  if (!t || !t.enrolled) return null
  if (t.requiredComplete) return 100
  return Math.max(0, Math.round(t.overallPct ?? 0))
}

/** Whole calendar-months between two YYYY-MM-DD dates (tz-free, anchored noon-UTC). */
export function monthsBetween(start: string | null | undefined, asOf: string): number | null {
  if (!start) return null
  const s = new Date(start + 'T12:00:00Z')
  const e = new Date(asOf + 'T12:00:00Z')
  if (isNaN(s.getTime()) || isNaN(e.getTime())) return null
  let months = (e.getUTCFullYear() - s.getUTCFullYear()) * 12 + (e.getUTCMonth() - s.getUTCMonth())
  if (e.getUTCDate() < s.getUTCDate()) months -= 1
  return months
}

export interface BuildSubscoresInput {
  distanceKm: number | null
  /** Estimated one-way commute minutes to THIS site (already personal-speed
   *  calibrated by the caller); null = no usable distance origin. */
  commuteMinutes: number | null
  /** true when the estimate used a claim-calibrated personal speed. */
  commuteCalibrated: boolean
  startDate: string | null
  signals: GuardSignals
  asOf: string
}

export function buildSubscores(input: BuildSubscoresInput, weights: FitWeights): FitSubscore[] {
  const { distanceKm, startDate, signals, asOf } = input
  const months = monthsBetween(startDate, asOf)
  const distance = distanceSubscore(distanceKm)
  const commute = commuteSubscore(input.commuteMinutes)
  const tenure = tenureSubscore(months)
  const discipline = disciplineSubscore(signals.iasCaseCount, signals.iasPenaltyTotal)
  const attendance = attendanceSubscore(signals.violationCount)
  const training = trainingSubscore(signals.training)
  const experience = experienceSubscore(signals.experienceMonths)

  return [
    {
      key: 'distance', label: FACTOR_LABELS.distance, value: distance, weight: weights.distance,
      detail: distanceKm == null ? 'home not geocoded' : `${distanceKm.toFixed(1)} km away`,
    },
    {
      key: 'commute', label: FACTOR_LABELS.commute, value: commute, weight: weights.commute,
      detail: input.commuteMinutes == null
        ? 'no distance data'
        : `~${formatMinutes(input.commuteMinutes)} one-way${input.commuteCalibrated ? ' · claim-calibrated' : ''}`,
    },
    {
      key: 'discipline', label: FACTOR_LABELS.discipline, value: discipline, weight: weights.discipline,
      detail: signals.iasCaseCount === 0 ? 'no IAS cases'
        : `${signals.iasCaseCount} case${signals.iasCaseCount === 1 ? '' : 's'}` +
          (signals.iasPenaltyTotal ? ` · ${signals.iasPenaltyTotal} penalty days` : ''),
    },
    {
      key: 'attendance', label: FACTOR_LABELS.attendance, value: attendance, weight: weights.attendance,
      detail: signals.violationCount === 0 ? 'no violations'
        : `${signals.violationCount} biometric violation${signals.violationCount === 1 ? '' : 's'}`,
    },
    {
      key: 'tenure', label: FACTOR_LABELS.tenure, value: tenure, weight: weights.tenure,
      detail: months == null ? 'no hire date'
        : `${Math.floor(months / 12)}y ${months % 12}m of service`,
    },
    {
      key: 'experience', label: FACTOR_LABELS.experience, value: experience, weight: weights.experience,
      detail: signals.experienceMonths == null ? 'no record'
        : `${Math.floor(signals.experienceMonths / 12)}y ${signals.experienceMonths % 12}m in security`,
    },
    {
      key: 'training', label: FACTOR_LABELS.training, value: training, weight: weights.training,
      detail: !signals.training.enrolled ? 'not enrolled'
        : signals.training.requiredComplete ? 'required modules complete'
        : `${Math.round(signals.training.overallPct ?? 0)}% complete`,
    },
  ]
}
