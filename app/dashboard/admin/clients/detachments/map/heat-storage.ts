// Per-user heat display-mode + last metric persistence (Map PR8). Mirrors
// density.ts / lens-storage.ts: read in a useState initializer — the map tree is
// ssr:false so there's no SSR markup to mismatch. NO leaflet imports.
import { HEAT_METRICS, type HeatMetricKey } from '@/lib/map-lenses/heat'

export type DisplayMode = 'pins' | 'heat'

export const DISPLAY_STORAGE_KEY = 'detachment-map:display'
export const HEAT_METRIC_STORAGE_KEY = 'detachment-map:heat-metric'

const METRIC_KEYS: readonly string[] = HEAT_METRICS.map((m) => m.key)

export function parseDisplayMode(raw: string | null): DisplayMode {
  return raw === 'heat' ? 'heat' : 'pins'
}
export function parseHeatMetric(raw: string | null): HeatMetricKey {
  return raw && METRIC_KEYS.includes(raw) ? (raw as HeatMetricKey) : 'density'
}

export function readStoredDisplayMode(): DisplayMode {
  try { return parseDisplayMode(localStorage.getItem(DISPLAY_STORAGE_KEY)) } catch { return 'pins' }
}
export function writeStoredDisplayMode(m: DisplayMode): void {
  try { localStorage.setItem(DISPLAY_STORAGE_KEY, m) } catch { /* quota / private mode */ }
}
export function readStoredHeatMetric(): HeatMetricKey {
  try { return parseHeatMetric(localStorage.getItem(HEAT_METRIC_STORAGE_KEY)) } catch { return 'density' }
}
export function writeStoredHeatMetric(k: HeatMetricKey): void {
  try { localStorage.setItem(HEAT_METRIC_STORAGE_KEY, k) } catch { /* quota / private mode */ }
}
