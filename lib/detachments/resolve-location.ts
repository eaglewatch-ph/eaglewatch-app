// Shared resolver: turn one detachment's location fields into coordinates.
// Tries Google Places Text Search FIRST (establishment-first — nails branded
// posts the address-first Geocoding API only reaches as 'approximate'), accepting
// it as rooftop only when the confidence guard passes; otherwise falls back to
// the Geocoding API. Plain server module (NOT 'use server') so both the batch
// action and the detachment-edit action can import it. Never throws.

import {
  buildGeocodeQuery,
  buildPlacesQuery,
  placesResultMatches,
  isUngeocodable,
  type GeocodableDetachment,
  type GeocodePrecision,
} from './geocode-query'
import { geocodeQuery } from './geocode'
import { placesTextSearch } from './places'

export type ResolvedLocation = {
  precision: GeocodePrecision
  lat?: number
  lng?: number
  source: 'google' | 'places'
  query: string | null
  // When Places returned a candidate that FAILED the confidence guard, we still
  // remember it (with coords) so the UI can offer a one-click manual confirm
  // instead of silently discarding a probably-right suggestion.
  rejectedPlace?: { lat: number; lng: number; formattedAddress: string; placeName: string }
}

export async function resolveLocation(d: GeocodableDetachment): Promise<ResolvedLocation> {
  // Roving/mobile post with no fixed address — not geocodable at all.
  if (isUngeocodable(d)) return { precision: 'failed', source: 'google', query: null }

  const placesQuery = buildPlacesQuery(d)
  const hit = await placesTextSearch(placesQuery)
  if (hit.kind === 'hit' && placesResultMatches(d, hit.formattedAddress)) {
    return { precision: 'rooftop', lat: hit.lat, lng: hit.lng, source: 'places', query: placesQuery }
  }

  // Fall back to the address-first Geocoding API. If Places DID return a
  // candidate but it failed the guard, attach it as a low-confidence suggestion.
  const geocodeQ = buildGeocodeQuery(d)
  const out = await geocodeQuery(geocodeQ)
  return {
    precision: out.precision, lat: out.lat, lng: out.lng, source: 'google', query: geocodeQ,
    ...(hit.kind === 'hit'
      ? { rejectedPlace: { lat: hit.lat, lng: hit.lng, formattedAddress: hit.formattedAddress, placeName: hit.placeName } }
      : {}),
  }
}
