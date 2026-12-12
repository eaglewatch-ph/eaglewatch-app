// lib/pagasa/provinces.ts
import booleanPointInPolygon from '@turf/boolean-point-in-polygon'
import phProvinces from './ph-provinces.geo.json'

type FC = { features: Array<{ properties: { name?: string }; geometry: any }> }

/** Canonicalize a province name for matching PAGASA areas ↔ GeoJSON features. */
export function normalizeProvince(name: string): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/province of/g, '')
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Province name for a lat/lng, or null if it falls in no province polygon.
 *  GeoJSON is [lng, lat]; we accept (lat, lng) and swap. */
export function resolveProvince(lat: number, lng: number, fc: FC = phProvinces as unknown as FC): string | null {
  const pt = { type: 'Point' as const, coordinates: [lng, lat] }
  for (const f of fc.features) {
    try {
      if (booleanPointInPolygon(pt as any, f as any)) return f.properties?.name ?? null
    } catch { /* skip malformed feature */ }
  }
  return null
}

/** Collapse NCR / Metro Manila name variants to one canonical display name so a
 *  PAGASA "Metro Manila"/"NCR" wind signal matches the GeoJSON's 4 split NCR
 *  district features (and vice-versa). Non-NCR names pass through trimmed. */
export function canonicalProvinceName(raw: string): string {
  const n = normalizeProvince(raw)
  if (
    n.startsWith('ncr') ||
    n.includes('national capital region') ||
    n === 'metro manila' ||
    n === 'metropolitan manila'
  ) {
    return 'Metro Manila'
  }
  return (raw ?? '').trim()
}

/** Every PH province display name in the GeoJSON (NCR appears as 4 district
 *  features). Used to resolve PAGASA's free-text wind-signal areas
 *  ("the northeastern portion of Cagayan …") back to whole provinces. */
export const PH_PROVINCE_NAMES: string[] = (phProvinces as unknown as FC).features
  .map((f) => f.properties?.name)
  .filter((n): n is string => typeof n === 'string' && n.length > 0)
