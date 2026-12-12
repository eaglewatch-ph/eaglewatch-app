// Cache key for one directed home→detachment coordinate pair, used by
// travel_route_cache. Rounding to 4 dp (~11 m) sits below geocode precision
// and absorbs float jitter, so the same physical pair always maps to the same
// row. Changed coordinates produce a NEW key — "recompute only on change"
// falls out of the keying, with no staleness bookkeeping.
//
// Pure and client-safe. scripts/travel-route-backfill.mjs imports it through
// scripts/alias-hook.mjs, so there is exactly one copy of this format.

export function routePairKey(
  originLat: number | null | undefined,
  originLng: number | null | undefined,
  destLat: number | null | undefined,
  destLng: number | null | undefined,
): string | null {
  const coords = [originLat, originLng, destLat, destLng]
  if (coords.some((c) => c == null || !Number.isFinite(c))) return null
  const [olat, olng, dlat, dlng] = coords as number[]
  return `${olat.toFixed(4)},${olng.toFixed(4)}>${dlat.toFixed(4)},${dlng.toFixed(4)}`
}
