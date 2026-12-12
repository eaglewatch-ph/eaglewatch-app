// lib/pagasa/affected-provinces.ts
// Filters the PH province GeoJSON down to the provinces currently under a wind
// signal, tagging each surviving feature with its level. Imports provinces.ts →
// SERVER-side use only; the client imports the AffectedFC TYPE only.
import type { SignalLevel } from './colors'
import { normalizeProvince, canonicalProvinceName } from './provinces'

type SourceFeature = { type: 'Feature'; properties: { name?: string }; geometry: unknown }
type SourceFC = { type: 'FeatureCollection'; features: SourceFeature[] }
export type AffectedFeature = { type: 'Feature'; properties: { name: string; level: SignalLevel }; geometry: unknown }
export type AffectedFC = { type: 'FeatureCollection'; features: AffectedFeature[] }

/** signalsByProvince keyed by normalizeProvince(canonicalProvinceName(name)) — match the same way. */
export function affectedProvinceFeatures(
  signalsByProvince: Map<string, SignalLevel>,
  fc: SourceFC,
): AffectedFC {
  const features: AffectedFeature[] = []
  if (signalsByProvince.size === 0) return { type: 'FeatureCollection', features }
  for (const f of fc.features) {
    const raw = f.properties?.name ?? ''
    const level = signalsByProvince.get(normalizeProvince(canonicalProvinceName(raw)))
    if (level) features.push({ type: 'Feature', properties: { name: raw, level }, geometry: f.geometry })
  }
  return { type: 'FeatureCollection', features }
}
