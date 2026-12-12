// Zoom-adaptive marker style (Map PR8 §4.5). Individual (non-clustered) markers
// render as small health DOTS below DOT_MAX_ZOOM, full teardrops at/above it.
// Clustering disables at zoom 13 (density.ts) so individual pins only exist at
// zoom ≥ 13 (or in the 'All pins' notch at any zoom) — the effective dot band is
// 13–14. Pure + unit-tested, mirroring label-mode.ts.
export const DOT_MAX_ZOOM = 15

export function markerDotMode(zoom: number): boolean {
  return zoom < DOT_MAX_ZOOM
}
