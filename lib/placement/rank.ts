import { haversineKm } from '@/lib/geo/haversine'
import { screenEmployee } from '@/lib/screening/comparator'
import type { ApplicantPoint, PlacementCredentials, PlacementSite, RankedPlacementSite } from './types'

export interface RankOptions {
  credentials: PlacementCredentials | null
  asOf: string
  maxDistanceKm?: number
  maxResults?: number
}

export function rankSites(applicant: ApplicantPoint, sites: PlacementSite[], opts: RankOptions): RankedPlacementSite[] {
  let ranked: RankedPlacementSite[] = sites.map((s) => ({
    ...s,
    distanceKm: haversineKm(applicant.lat, applicant.lng, s.lat, s.lng),
    screening: opts.credentials ? screenEmployee(opts.credentials, s.criteria, { asOf: opts.asOf }) : null,
  }))
  if (opts.maxDistanceKm != null) ranked = ranked.filter((s) => s.distanceKm <= opts.maxDistanceKm!)
  ranked.sort((a, b) => a.distanceKm - b.distanceKm)
  if (opts.maxResults != null) ranked = ranked.slice(0, opts.maxResults)
  return ranked
}
