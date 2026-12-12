// Pure geometry for the SA territory map. No clock, no I/O.

export interface LatLng {
  lat: number
  lng: number
}

const EARTH_RADIUS_KM = 6371.0088

const toRad = (deg: number): number => (deg * Math.PI) / 180

/** Great-circle ("straight-line") distance in kilometres, not road distance. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)))
}

// x = lng, y = lat. Positive when o -> a -> b turns counter-clockwise.
const cross = (o: LatLng, a: LatLng, b: LatLng): number =>
  (a.lng - o.lng) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lng - o.lng)

/**
 * Convex hull by Andrew's monotone chain with a strict cross product (points on
 * an edge are dropped). Returns the vertices counter-clockwise starting at the
 * lowest lng (ties: lowest lat), so the result does not depend on input order.
 * Fewer than 3 distinct points, or all collinear, gives [].
 */
export function convexHull<P extends LatLng>(points: readonly P[]): P[] {
  const sorted = [...points].sort((a, b) => a.lng - b.lng || a.lat - b.lat)
  const unique: P[] = []
  for (const pt of sorted) {
    const last = unique[unique.length - 1]
    if (!last || last.lng !== pt.lng || last.lat !== pt.lat) unique.push(pt)
  }
  if (unique.length < 3) return []

  const lower: P[] = []
  for (const pt of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pt) <= 0) lower.pop()
    lower.push(pt)
  }
  const upper: P[] = []
  for (let i = unique.length - 1; i >= 0; i--) {
    const pt = unique[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pt) <= 0) upper.pop()
    upper.push(pt)
  }
  lower.pop()
  upper.pop()
  const hull = [...lower, ...upper]
  // All points collinear collapses to two endpoints.
  return hull.length < 3 ? [] : hull
}
