// Loader for the geocoding maintenance page. `*-data.ts` is intentionally NOT
// in the rate-limit glob (it's a read loader, not a 'use server' action).

import { createClient } from '@/lib/supabase/server'

export interface GeocodingRow {
  id: string
  name: string
  city: string | null
  area: string | null
  address_1: string | null
  latitude: number | null
  longitude: number | null
  geocode_precision: string | null
  geocode_source: string | null
  geocode_stale: boolean
  geocoded_at: string | null
}

export interface GeocodingPageData {
  activeTotal: number
  mappedPrecise: number
  // Provenance of the precisely-mapped sites (which resolver pinned each).
  preciseBySource: { places: number; google: number; manual: number }
  // Active sites that have ANY coordinates (precise or not) + the most recent
  // geocode timestamp across active sites (ISO string) — drive the freshness header.
  withCoords: number
  lastGeocodedAt: string | null
  needsAttention: GeocodingRow[] // no coords, failed, approximate, or stale
}

export async function getGeocodingPageData(): Promise<GeocodingPageData> {
  const supabase = await createClient()
  const { data } = await supabase
    .from('detachments')
    .select('id, name, city, area, address_1, latitude, longitude, geocode_precision, geocode_source, geocode_stale, geocoded_at')
    .in('status', ['operational', 'single_post'])
    .order('name')
  const rows = (data ?? []) as unknown as GeocodingRow[]

  const isPrecise = (r: GeocodingRow) =>
    r.latitude != null && !r.geocode_stale &&
    (r.geocode_precision === 'rooftop' || r.geocode_precision === 'range' || r.geocode_precision === 'manual')

  const precise = rows.filter(isPrecise)
  const preciseBySource = { places: 0, google: 0, manual: 0 }
  for (const r of precise) {
    if (r.geocode_source && r.geocode_source in preciseBySource) {
      preciseBySource[r.geocode_source as keyof typeof preciseBySource]++
    }
  }

  let lastGeocodedAt: string | null = null
  for (const r of rows) {
    if (r.geocoded_at && (!lastGeocodedAt || r.geocoded_at > lastGeocodedAt)) lastGeocodedAt = r.geocoded_at
  }

  const needsAttention = rows.filter((r) => !isPrecise(r))
  return {
    activeTotal: rows.length,
    mappedPrecise: precise.length,
    preciseBySource,
    withCoords: rows.filter((r) => r.latitude != null).length,
    lastGeocodedAt,
    needsAttention,
  }
}
