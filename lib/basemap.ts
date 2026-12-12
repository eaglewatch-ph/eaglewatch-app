// lib/basemap.ts
//
// CARTO basemap tiles. Since Sept 2026 CARTO serves every keyless tile as an
// "API KEY REQUIRED" watermark (carto.com/basemaps/apikey). The key is public
// by design — it rides in every tile URL — so it lives in a NEXT_PUBLIC_ var,
// which Next inlines at build time: a changed key needs a redeploy. The free
// commercial tier is 1M requests/month; the attribution must stay visible.

// Referenced literally so Next can inline it into client bundles.
const CARTO_KEY = process.env.NEXT_PUBLIC_CARTO_BASEMAPS_KEY?.trim() || null

export const CARTO_ATTRIBUTION = '&copy; OpenStreetMap contributors, &copy; CARTO'

export type CartoRasterStyle = 'light_all' | 'dark_all'

/** Append the CARTO key to a basemaps.cartocdn.com URL; any other URL (and
 *  every URL when no key is configured) passes through untouched. */
export function withCartoKey(url: string, key: string | null = CARTO_KEY): string {
  if (!key) return url
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return url
  }
  if (host !== 'basemaps.cartocdn.com' && !host.endsWith('.basemaps.cartocdn.com')) return url
  if (/[?&]key=/.test(url)) return url
  return `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}`
}

/** Leaflet tile-URL template for a CARTO raster style ({r} = retina suffix). */
export function cartoRasterUrl(style: CartoRasterStyle, key: string | null = CARTO_KEY): string {
  const base = `https://basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png`
  return key ? `${base}?key=${encodeURIComponent(key)}` : base
}

// ---------------------------------------------------------------------------
// Staying inside the free tier. CARTO counts every tile, and a free key has no
// card on file, so going over cannot bill us — it can only stop the maps. Two
// guards: load fewer tiles, and fall back to keyless OpenStreetMap tiles when
// CARTO starts refusing ours.
// ---------------------------------------------------------------------------

/** The Philippines plus a margin — every Eaglewatch site is inside it, so
 *  panning past it (or zooming out to the neighbours) only burns tiles.
 *  Leaflet order: [[south, west], [north, east]]. */
export const PH_MAX_BOUNDS: [[number, number], [number, number]] = [[3.5, 114], [22.5, 129]]

/** Whole-country view; further out shows nothing we operate in. */
export const BASEMAP_MIN_ZOOM = 5

/** MapContainer / L.map options: hard stop at the PH bounds, no world view. */
export const PH_MAP_OPTIONS = {
  maxBounds: PH_MAX_BOUNDS,
  maxBoundsViscosity: 1,
  minZoom: BASEMAP_MIN_ZOOM,
} as const

/** Leaflet TileLayer options that cut tile requests without changing what the
 *  user sees: no off-screen buffer ring beyond one tile (default 2), and no
 *  tiles fetched for the in-between zoom levels a zoom animation flies past. */
export const TILE_SAVING_OPTIONS = {
  keepBuffer: 1,
  updateWhenZooming: false,
  updateWhenIdle: true,
} as const

/** Keyless fallback. OSM's tile policy allows light use with attribution. */
export const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
export const OSM_ATTRIBUTION = '&copy; OpenStreetMap contributors'

/** Keyless vector fallback (OpenFreeMap) for a CARTO GL style. */
export function fallbackStyleUrl(cartoStyleUrl: string): string {
  return /positron/.test(cartoStyleUrl)
    ? 'https://tiles.openfreemap.org/styles/positron'
    : 'https://tiles.openfreemap.org/styles/dark'
}

/** Tile errors tolerated before switching provider — a flaky connection drops
 *  the odd tile; a refused key (over quota, revoked) fails every one. */
export const FALLBACK_AFTER_TILE_ERRORS = 4

/** Count tile errors; call `onTrip` exactly once when the threshold is met. */
export function createTileErrorTrip(onTrip: () => void, threshold = FALLBACK_AFTER_TILE_ERRORS): () => void {
  let errors = 0
  let tripped = false
  return () => {
    if (tripped) return
    errors += 1
    if (errors >= threshold) {
      tripped = true
      onTrip()
    }
  }
}
