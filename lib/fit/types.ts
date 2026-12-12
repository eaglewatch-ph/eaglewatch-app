import type { ScreeningResult } from '@/lib/screening/types'
import type { NeedResult } from '@/lib/placement/need'
import type { RankedPlacementSite } from '@/lib/placement/types'

export type FitFactorKey = 'distance' | 'commute' | 'discipline' | 'attendance' | 'tenure' | 'experience' | 'training'

export interface FitWeights {
  distance: number
  commute: number
  discipline: number
  attendance: number
  tenure: number
  experience: number
  training: number
}

/** Raw per-guard signals (from the fit_guard_signals RPC). */
export interface GuardSignals {
  iasCaseCount: number
  iasPenaltyTotal: number
  violationCount: number
  /** Total prior security-industry months (employee_work_experience). null = no records → factor drops out. */
  experienceMonths: number | null
  training: {
    enrolled: boolean
    requiredComplete: boolean | null
    overallPct: number | null
  }
}

/** Minimal guard shape the engine needs (screening fields + tenure + signals). */
export interface FitGuardCore {
  id: string
  birth_date: string | null
  height_feet: number | null
  height_inches: number | null
  educational_attainment: string | null
  status: string
  startDate: string | null
  signals: GuardSignals
}

export interface FitSubscore {
  key: FitFactorKey
  label: string
  /** 0–100, or null when the factor has no datum for this guard/site. */
  value: number | null
  /** the configured weight (for display + tooltip). */
  weight: number
  /** human-readable detail, e.g. "3.2 km from home", "no IAS cases", "2 violations". */
  detail: string
}

export type OriginSource = 'home' | 'current_site' | 'none'

export interface FitResult {
  /** weighted 0–100 over the factors that have data. */
  overall: number
  subscores: FitSubscore[]
  /** screening verdict vs this site's criteria (null when no criteria set). */
  screening: ScreeningResult | null
  hasNeed: boolean
  /** true when the guard passes this site's screening (or no criteria) — for filtering. */
  eligible: boolean
}

export interface FitRankedSite extends RankedPlacementSite {
  fit: FitResult
}

export type { NeedResult }
