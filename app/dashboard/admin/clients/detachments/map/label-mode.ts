// Always-on map-label mode: 'auto' (zoom-gated, default) | 'on' | 'off'.
// Persisted per user, mirroring density.ts's localStorage guards. The map tree
// mounts client-only (MapView.dynamic is ssr:false) so a useState initializer
// may call readStoredLabelMode directly — no SSR markup to mismatch.
export type LabelMode = 'auto' | 'on' | 'off'

export const DEFAULT_LABEL_MODE: LabelMode = 'auto'
export const LABEL_MODE_STORAGE_KEY = 'detachment-map:label-mode'

// Labels turn on at/above this zoom in 'auto' mode. 13 = the de-cluster zoom of
// the four default density notches (density.ts) — by then pins are individual and
// spread enough to read. Deliberately NOT the notch value: the "All pins" notch
// de-clusters at zoom 1, which would spam labels nationwide.
export const LABEL_MIN_ZOOM = 13

export function parseLabelMode(raw: string | null): LabelMode {
  return raw === 'auto' || raw === 'on' || raw === 'off' ? raw : DEFAULT_LABEL_MODE
}

export function readStoredLabelMode(): LabelMode {
  try { return parseLabelMode(localStorage.getItem(LABEL_MODE_STORAGE_KEY)) }
  catch { return DEFAULT_LABEL_MODE }
}

export function writeStoredLabelMode(m: LabelMode): void {
  try { localStorage.setItem(LABEL_MODE_STORAGE_KEY, m) }
  catch { /* quota / private mode */ }
}

export function shouldShowLabels(mode: LabelMode, zoom: number): boolean {
  if (mode === 'on') return true
  if (mode === 'off') return false
  return zoom >= LABEL_MIN_ZOOM
}
