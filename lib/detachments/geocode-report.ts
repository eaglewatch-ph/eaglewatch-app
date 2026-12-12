// Pure helpers for the geocode batch report and for deciding whether a
// detachment edit invalidated its coordinates. NO 'use server'.

import type { GeocodePrecision } from './geocode-query'
import { normalizeOptionLabel } from '@/lib/option-lists/registry'

export type GeocodeSource = 'google' | 'places' | 'manual'

export interface GeocodeResultRow {
  id: string
  name: string
  precision: GeocodePrecision
  source?: GeocodeSource
}

export interface GeocodeReport {
  total: number
  counts: Record<GeocodePrecision, number>
  precisePct: number
  // Precise hits (rooftop/range) broken down by which provider resolved them.
  bySource: { places: number; google: number; manual: number }
  needsAttention: Array<{ id: string; name: string; precision: GeocodePrecision }>
}

export function summarizeGeocodeResults(rows: GeocodeResultRow[]): GeocodeReport {
  const counts: Record<GeocodePrecision, number> = {
    rooftop: 0, range: 0, approximate: 0, manual: 0, failed: 0,
  }
  const bySource = { places: 0, google: 0, manual: 0 }
  for (const r of rows) {
    counts[r.precision]++
    const precise = r.precision === 'rooftop' || r.precision === 'range'
    if (precise && r.source && r.source in bySource) bySource[r.source]++
  }
  const total = rows.length
  const precise = counts.rooftop + counts.range
  const precisePct = total === 0 ? 0 : Math.round((precise / total) * 100)
  const needsAttention = rows
    .filter((r) => r.precision === 'approximate' || r.precision === 'failed')
    .map((r) => ({ id: r.id, name: r.name, precision: r.precision }))
  return { total, counts, precisePct, bySource, needsAttention }
}

type LocationFields = {
  name: string | null
  address_1: string | null
  address_2: string | null
  city: string | null
  area: string | null
}

const norm = (v: string | null | undefined) => (v ?? '').trim()

// City comes from the managed option list, which matches case-insensitively on
// the whitespace-collapsed form and stores the listed spelling. A stored
// 'QUEZON CITY' posted back as the listed 'Quezon City' is the same place, so
// it must not count as a location change (that would re-geocode and could
// overwrite the pin). Other fields stay trim-only: they are free text.
const normCity = (v: string | null | undefined) => normalizeOptionLabel(v ?? '').toLowerCase()

export function locationFieldsChanged(before: LocationFields, after: LocationFields): boolean {
  const keys: (keyof LocationFields)[] = ['name', 'address_1', 'address_2', 'city', 'area']
  return keys.some((k) =>
    k === 'city' ? normCity(before[k]) !== normCity(after[k]) : norm(before[k]) !== norm(after[k]),
  )
}
