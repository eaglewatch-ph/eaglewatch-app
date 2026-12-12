import type { FitGuardCore, FitResult } from '@/lib/fit/types'
import type { ResolvedScreeningCriteria, ScreeningResult } from '@/lib/screening/types'
import type { NeedResult } from '@/lib/placement/need'
import type { PoolFigures } from '@/lib/demand/relievers'

export type CandidateGroup = 'available' | 'transfer'
export type TransferMode = 'surplus' | 'any'

export interface RosterTarget {
  detachmentId: string
  name: string
  clientName: string | null
  city: string | null
  address: string | null
  lat: number | null
  lng: number | null
  criteria: ResolvedScreeningCriteria
  hasCriteria: boolean
  need: NeedResult
  /** The target's pool: itself, its main and every live sub (just itself when unlinked). Pool-mates are not transfer candidates. */
  poolMemberIds: string[]
  /** Set when the target is a sub-detachment: the main it is pooled with. */
  poolMainName: string | null
}

export interface RosterSlots {
  total: number
  regulars: number
  relievers: number
  buffer: number
}

/** Source-site impact when a deployed guard is pulled as a transfer. */
export interface SourceBalance {
  detachmentId: string
  detachmentName: string          // "{sub} (pooled with {main})" when the source is a sub
  onDutyBefore: number
  onDutyAfter: number          // onDutyBefore - 1
  requiredManpower: number     // the source pool's neededToday
  relieverStatus: PoolFigures['status']
  breaksSource: boolean        // onDutyAfter < requiredManpower
}

/** One guard fed into the pure ranker (distance precomputed by the caller). */
export interface CandidateInput {
  guardId: string
  fullName: string
  guardCode: string | null
  status: string
  group: CandidateGroup
  guard: FitGuardCore
  distanceKm: number | null
  homeLat: number | null
  homeLng: number | null
  distanceCountsInScore: boolean
  availabilityDate: string | null     // temp-out return date; null = available now
  sourceDetachmentId: string | null
  sourceDetachmentName: string | null
  sourceBalance: SourceBalance | null
  overqualifiedAtSource: boolean
}

export interface RosterCandidate extends Omit<CandidateInput, 'guard' | 'distanceCountsInScore'> {
  fit: FitResult
  screening: ScreeningResult | null
}

export interface RankTargetContext {
  criteria: ResolvedScreeningCriteria
  need: NeedResult
}

export interface RosterPlan {
  target: RosterTarget
  slots: RosterSlots
  available: RosterCandidate[]
  transfers: RosterCandidate[]
  transferMode: TransferMode
}

// Runtime candidate status sets live in ./statuses (kept out of this type-only module).
