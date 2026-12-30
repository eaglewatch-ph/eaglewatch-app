// Loader for the geocoding maintenance page. `*-data.ts` is intentionally NOT
// in the rate-limit glob (it's a read loader, not a 'use server' action).

import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import type { DetachmentStatus } from '@/types/master-lists'

const GEOCODING_COLUMNS = 'id, name, city, area, address_1, latitude, longitude, geocode_precision, geocode_source, geocode_stale, geocoded_at'
const ACTIVE_STATUSES: DetachmentStatus[] = ['operational', 'single_post']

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

function isPrecise(r: GeocodingRow): boolean {
  return r.latitude != null && !r.geocode_stale &&
    (r.geocode_precision === 'rooftop' || r.geocode_precision === 'range' || r.geocode_precision === 'manual')
}

// One active site picked by id (`?site=`), whatever the state of its pin: the needs-attention list below
// never holds a site whose pin is exact but wrong.
export type GeocodingSiteResult =
  | { kind: 'found'; row: GeocodingRow; precise: boolean }
  | { kind: 'not-found' }
  | { kind: 'read-failed' }

export async function getGeocodingSite(id: string): Promise<GeocodingSiteResult> {
  if (!isUuid(id)) return { kind: 'not-found' }
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('detachments')
    .select(GEOCODING_COLUMNS)
    .eq('id', id)
    .in('status', ACTIVE_STATUSES)
    .maybeSingle()
  if (error) {
    console.error('[geocoding] site read failed', { id, error })
    return { kind: 'read-failed' }
  }
  if (!data) return { kind: 'not-found' }
  const row = data as unknown as GeocodingRow
  return { kind: 'found', row, precise: isPrecise(row) }
}

export async function getGeocodingPageData(): Promise<GeocodingPageData> {
  const supabase = await createClient()
  const { data } = await supabase
    .from('detachments')
    .select(GEOCODING_COLUMNS)
    .in('status', ACTIVE_STATUSES)
    .order('name')
  const rows = (data ?? []) as unknown as GeocodingRow[]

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
