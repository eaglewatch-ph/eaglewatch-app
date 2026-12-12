// Per-user map viewport persistence (zoom + center), SCOPED per filter-state so
// each saved view (= its filter querystring; there is no ?view=<id>, the active
// view is derived) remembers its own camera. The empty suffix keeps the legacy
// base key (back-compat). The map tree mounts client-only (MapView.dynamic is
// ssr:false) → reading in a useState initializer is safe. NO Leaflet imports.

export type MapViewport = { center: [number, number]; zoom: number }

export const VIEWPORT_STORAGE_KEY = 'detachment-map:viewport'

/** localStorage key for a given filter-state suffix; empty/absent → the base key. */
export function viewportStorageKey(suffix?: string): string {
  return suffix ? `${VIEWPORT_STORAGE_KEY}:${suffix}` : VIEWPORT_STORAGE_KEY
}

export function parseViewport(raw: string | null): MapViewport | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    if (
      v && Array.isArray(v.center) && v.center.length === 2 &&
      typeof v.center[0] === 'number' && Number.isFinite(v.center[0]) &&
      typeof v.center[1] === 'number' && Number.isFinite(v.center[1]) &&
      typeof v.zoom === 'number' && Number.isFinite(v.zoom)
    ) {
      return { center: [v.center[0], v.center[1]], zoom: v.zoom }
    }
  } catch { /* malformed */ }
  return null
}

export function readStoredViewport(suffix?: string): MapViewport | null {
  try { return parseViewport(localStorage.getItem(viewportStorageKey(suffix))) }
  catch { return null }
}

export function writeStoredViewport(v: MapViewport, suffix?: string): void {
  try { localStorage.setItem(viewportStorageKey(suffix), JSON.stringify(v)) }
  catch { /* quota / private mode */ }
}
