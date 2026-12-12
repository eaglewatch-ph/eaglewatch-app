// Server-side wrapper around the Google Routes API (computeRoutes, BASIC tier
// — the X-Goog-FieldMask below is what keeps each call inside the 10k/month
// free bucket; adding traffic-aware fields moves it to a paid SKU).
//
// DELIBERATE deviation from geocode.ts/places.ts: outcomes are discriminated.
// A blown quota, bad key, or network failure returns { status: 'error' } —
// callers must never record it as 'no_route'. Only a genuinely empty routes
// response is no_route. Never throws.

export type RouteOutcome =
  | { status: 'ok'; roadKm: number; freeflowMinutes: number }
  | { status: 'no_route' }
  | { status: 'error'; reason: string }

type LatLng = { lat: number; lng: number }

export async function computeRoute(origin: LatLng, dest: LatLng): Promise<RouteOutcome> {
  const key = process.env.GOOGLE_ROUTES_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY
  if (!key) {
    console.error('[routes] no GOOGLE_ROUTES_API_KEY / GOOGLE_GEOCODING_API_KEY set')
    return { status: 'error', reason: 'missing API key' }
  }
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        // Basic-tier field mask — distance + duration only. Do NOT add fields
        // without re-checking the SKU table.
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lng } } },
        destination: { location: { latLng: { latitude: dest.lat, longitude: dest.lng } } },
        travelMode: 'DRIVE',
      }),
    })
    if (!res.ok) {
      const reason = `HTTP ${res.status} ${res.statusText}`
      console.error('[routes]', reason)
      return { status: 'error', reason }
    }
    const data = (await res.json()) as {
      routes?: Array<{ distanceMeters?: number; duration?: string }>
    }
    const route = data.routes?.[0]
    if (!route || typeof route.distanceMeters !== 'number' || !route.duration) {
      return { status: 'no_route' }
    }
    const seconds = parseInt(route.duration.replace(/s$/, ''), 10)
    if (!Number.isFinite(seconds)) return { status: 'no_route' }
    return {
      status: 'ok',
      roadKm: Math.round((route.distanceMeters / 1000) * 10) / 10,
      freeflowMinutes: Math.max(1, Math.round(seconds / 60)),
    }
  } catch (err) {
    console.error('[routes] fetch failed', err)
    return { status: 'error', reason: err instanceof Error ? err.message : 'fetch failed' }
  }
}
