// Rough drive-time estimate from a straight-line (haversine) distance.
//
// We have only the as-the-crow-flies km between an origin and a site (no routing
// API call per site — that would be N paid Google Distance-Matrix requests per
// search). For a quick "is this commutable?" read, approximate road time from the
// straight-line distance with a Metro-Manila-tuned heuristic:
//   • road distance ≈ ROAD_FACTOR × straight-line (streets aren't straight)
//   • average city speed ≈ AVG_KMH (heavy MM traffic)
// The result is intentionally labelled as an estimate (~X min) in the UI.
//
// Swap-in point: if a real per-site drive time is ever wanted, replace the call
// sites with a Distance-Matrix-backed value — the display already treats it as
// an estimate so the contract doesn't change.

const ROAD_FACTOR = 1.3
const AVG_KMH = 18

/**
 * Whole-minute drive-time estimate for a straight-line distance in km.
 * Returns null for null/NaN/negative input; floors the result at 1 minute for
 * any positive distance so a nearby (but non-zero) site never reads "0 min".
 */
export function estimateTravelMinutes(km: number | null | undefined): number | null {
  if (km == null || !Number.isFinite(km) || km < 0) return null
  if (km === 0) return 0
  const minutes = ((km * ROAD_FACTOR) / AVG_KMH) * 60
  return Math.max(1, Math.round(minutes))
}
