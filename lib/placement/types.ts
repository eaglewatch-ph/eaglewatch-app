import type { ResolvedScreeningCriteria, ScreeningResult, ScreenableEmployee } from '@/lib/screening/types'
import type { NeedResult } from './need'

export interface PlacementSite {
  detachmentId: string
  name: string
  clientId: string | null
  clientName: string | null
  city: string | null
  area: string | null
  /** Composed street address (address_1 + address_2 + city), null when none on file. */
  address: string | null
  /** MD-BDO pattern (Manning-Day : Beat-Day-Off ratio, e.g. "6:1") — drives reliever math. */
  mdBdoPattern: string | null
  /** On-site client contact (detachments.contact_name / contact_number). */
  contactName: string | null
  contactNumber: string | null
  /** Detachment Commander (detachment_supervisors.position='Detachment Commander') + their contact number. */
  commanderName: string | null
  commanderContact: string | null
  /** Demand-chart cluster key (SA/DC + area). Sites sharing a clusterKey are one
   *  consolidated detachment — the Placement Finder groups them into one card. */
  clusterKey: string | null
  /** All member-site names in this site's cluster (incl. non-geocoded siblings). */
  clusterMemberNames: string[]
  lat: number
  lng: number
  need: NeedResult
  criteria: ResolvedScreeningCriteria
  /** Site minimum total experience (yrs), or null. From detachments.min_years_experience. */
  minYearsExperience: number | null
}

export interface RankedPlacementSite extends PlacementSite {
  distanceKm: number
  screening: ScreeningResult | null
  /** Cached Google road minutes (congestion-adjusted) home→site, when the
   *  pair has been road-checked. Overrides the km-based commute estimate. */
  routedMinutes?: number | null
}

export interface PlacementCredentials extends ScreenableEmployee {}

export interface ApplicantPoint {
  lat: number
  lng: number
}
