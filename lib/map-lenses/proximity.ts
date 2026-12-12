// Pure radius / nearest-site / supervisor-territory math over loaded map pins.
// Client-safe; reuses lib/geo. No leaflet, no server imports (Map PR8 §4.7–4.8).
import { haversineKm } from '@/lib/geo/haversine'
import { estimateTravelMinutes } from '@/lib/geo/travel'
import type { LensPin } from './types'

export type GeoSite = {
  id: string
  name: string
  lat: number
  lng: number
  clientName?: string | null
  onDuty?: number
  dcEmployeeId?: string | null
  dcName?: string | null
}

/** The GeoSite a loaded lens pin contributes to radius / nearest / territory math. On-duty comes from the pin's
 *  `coverage`, which a pooled sub leaves undefined (its guards are inside its main's pool total) — so a pool is
 *  summed once. */
export function geoSiteOfPin(
  p: Pick<LensPin, 'id' | 'name' | 'lat' | 'lng' | 'coverage' | 'dcEmployeeId' | 'dcName'>,
): GeoSite {
  return { id: p.id, name: p.name, lat: p.lat, lng: p.lng, onDuty: p.coverage?.onDuty, dcEmployeeId: p.dcEmployeeId ?? null, dcName: p.dcName ?? null }
}

export type RadiusResult = { sites: (GeoSite & { km: number })[]; guards: number }

/** Sites whose centre is within `km` of the origin, nearest first, + total on-duty guards. */
export function sitesWithinRadius(origin: { lat: number; lng: number }, sites: GeoSite[], km: number): RadiusResult {
  const within = sites
    .map((s) => ({ ...s, km: haversineKm(origin.lat, origin.lng, s.lat, s.lng) }))
    .filter((s) => s.km <= km)
    .sort((a, b) => a.km - b.km)
  const guards = within.reduce((sum, s) => sum + (s.onDuty ?? 0), 0)
  return { sites: within, guards }
}

export type NearbySite = GeoSite & { km: number; minutes: number | null }

/** The `n` nearest OTHER sites to the focus (excludes the focus by id), with travel estimate. */
export function nearestSites(focus: GeoSite, sites: GeoSite[], n: number): NearbySite[] {
  return sites
    .filter((s) => s.id !== focus.id)
    .map((s) => {
      const km = haversineKm(focus.lat, focus.lng, s.lat, s.lng)
      return { ...s, km, minutes: estimateTravelMinutes(km) }
    })
    .sort((a, b) => a.km - b.km)
    .slice(0, n)
}

/** Other sites covered by the focus site's commander (same dcEmployeeId), nearest first. */
export function sitesBySupervisor(focus: GeoSite, sites: GeoSite[]): NearbySite[] {
  if (!focus.dcEmployeeId) return []
  return sites
    .filter((s) => s.id !== focus.id && s.dcEmployeeId === focus.dcEmployeeId)
    .map((s) => {
      const km = haversineKm(focus.lat, focus.lng, s.lat, s.lng)
      return { ...s, km, minutes: estimateTravelMinutes(km) }
    })
    .sort((a, b) => a.km - b.km)
}
