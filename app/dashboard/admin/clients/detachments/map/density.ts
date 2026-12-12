// Pure density-notch config for the detachment map's pin-density slider.
// NO Leaflet imports — client-safe and unit-tested, like pin-record.ts.

export type DensityNotch = {
  key: 'grouped' | 'balanced' | 'dense' | 'denser' | 'all'
  label: string
  /** leaflet.markercluster maxClusterRadius (px) — bigger = chunkier bubbles */
  maxClusterRadius: number
  /** Zoom level at/above which clustering is OFF. 13 ≈ city zoom; 1 = always individual pins (zoom 0 is world-level, unreachable in practice). */
  disableClusteringAtZoom: number
}

// Owner-locked 5-notch scale (Map Program spec §2 + §4 A1): Grouped 80 →
// Balanced 50 → Dense 30 (default) → Denser 15 → All pins (clustering off —
// disableClusteringAtZoom 1 keeps the SAME MarkerClusterGroup code path
// instead of conditionally unwrapping the markers; maxClusterRadius 1 is
// moot at that point but kept tiny for safety at zoom 0).
export const DENSITY_NOTCHES: DensityNotch[] = [
  { key: 'grouped',  label: 'Grouped',  maxClusterRadius: 80, disableClusteringAtZoom: 13 },
  { key: 'balanced', label: 'Balanced', maxClusterRadius: 50, disableClusteringAtZoom: 13 },
  { key: 'dense',    label: 'Dense',    maxClusterRadius: 30, disableClusteringAtZoom: 13 },
  { key: 'denser',   label: 'Denser',   maxClusterRadius: 15, disableClusteringAtZoom: 13 },
  { key: 'all',      label: 'All pins', maxClusterRadius: 1,  disableClusteringAtZoom: 1 },
]

export const DEFAULT_DENSITY_INDEX = 2 // 'dense'

export const DENSITY_STORAGE_KEY = 'detachment-map:density'

// Parse a persisted value back to a valid notch index. The notch KEY is what
// gets stored (stable if the scale is ever reordered/extended) — anything
// else (old formats, garbage, null) falls back to the default.
export function parseDensityIndex(raw: string | null): number {
  if (!raw) return DEFAULT_DENSITY_INDEX
  const i = DENSITY_NOTCHES.findIndex((n) => n.key === raw)
  return i === -1 ? DEFAULT_DENSITY_INDEX : i
}

export function clampDensityIndex(i: number): number {
  if (!Number.isInteger(i)) return DEFAULT_DENSITY_INDEX
  return Math.min(Math.max(i, 0), DENSITY_NOTCHES.length - 1)
}

// localStorage wrappers — guarded like QueuePageShell's column prefs (quota /
// private mode / no-window all degrade to the default). The map tree mounts
// client-only (MapView.dynamic is `ssr: false`), so a useState INITIALIZER may
// call readStoredDensity directly — there is no SSR markup to mismatch.
export function readStoredDensity(): number {
  try { return parseDensityIndex(localStorage.getItem(DENSITY_STORAGE_KEY)) }
  catch { return DEFAULT_DENSITY_INDEX }
}
export function writeStoredDensity(i: number): void {
  try { localStorage.setItem(DENSITY_STORAGE_KEY, DENSITY_NOTCHES[clampDensityIndex(i)].key) }
  catch { /* quota / private mode */ }
}
