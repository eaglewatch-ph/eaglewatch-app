// Server-side wrapper around Google Places "Text Search" (legacy endpoint).
// Establishment-first lookup: resolves a branded post ("McDonald's Apalit") to a
// rooftop-precision point that the address-first Geocoding API misses. Plain
// library (NOT 'use server'); never throws — callers get { kind: 'none' } and
// fall back to the Geocoding path.

export type PlacesOutcome =
  | { kind: 'hit'; lat: number; lng: number; formattedAddress: string; placeName: string }
  | { kind: 'none' }

const NONE: PlacesOutcome = { kind: 'none' }

// Uses a dedicated GOOGLE_PLACES_API_KEY when present, else the existing
// GOOGLE_GEOCODING_API_KEY (the same Google Cloud key with the Places API
// enabled works for both services).
function placesKey(): string | undefined {
  return process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY
}

export async function placesTextSearch(query: string): Promise<PlacesOutcome> {
  const key = placesKey()
  if (!key) {
    console.warn('[places] no Places/Geocoding API key set — returning none')
    return NONE
  }
  const url =
    'https://maps.googleapis.com/maps/api/place/textsearch/json' +
    `?query=${encodeURIComponent(query)}&region=ph&key=${key}`
  try {
    const res = await fetch(url)
    if (!res.ok) { console.error('[places] HTTP', res.status, res.statusText); return NONE }
    const data = (await res.json()) as {
      status?: string
      error_message?: string
      results?: Array<{
        name?: string
        formatted_address?: string
        geometry?: { location?: { lat: number; lng: number } }
      }>
    }
    // ZERO_RESULTS is normal for a vague site; anything else non-OK is a fault we
    // treat as "no Places answer" and let Geocoding try — but log Google's reason
    // (REQUEST_DENIED for a key not enabled for the legacy Places API, etc.).
    if (data.status && data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
      console.error('[places] Google status', data.status, data.error_message ?? '')
    }
    if (data.status !== 'OK' || !data.results?.length) return NONE
    const top = data.results[0]
    const loc = top.geometry?.location
    if (!loc || typeof loc.lat !== 'number' || typeof loc.lng !== 'number') return NONE
    return {
      kind: 'hit',
      lat: loc.lat,
      lng: loc.lng,
      formattedAddress: top.formatted_address ?? '',
      placeName: top.name ?? '',
    }
  } catch (err) {
    console.error('[places] fetch failed', err)
    return NONE
  }
}
