// Server-side I/O wrapper around Google Geocoding + short-link resolution.
// Plain library (NOT 'use server'); never throws — callers get a 'failed'
// precision or { kind: 'none' } and keep going.

import { mapGoogleLocationType, type GeocodePrecision } from './geocode-query'
import { parseMapsLink, type ParsedMapsLink } from './maps-link'

export interface GeocodeOutcome {
  precision: GeocodePrecision // 'rooftop' | 'range' | 'approximate' | 'failed'
  lat?: number
  lng?: number
}

const FAILED: GeocodeOutcome = { precision: 'failed' }

export async function geocodeQuery(query: string): Promise<GeocodeOutcome> {
  const key = process.env.GOOGLE_GEOCODING_API_KEY
  if (!key) {
    console.warn('[geocode] GOOGLE_GEOCODING_API_KEY not set — returning failed')
    return FAILED
  }
  const url =
    'https://maps.googleapis.com/maps/api/geocode/json' +
    `?address=${encodeURIComponent(query)}&components=country:PH&region=ph&key=${key}`
  try {
    const res = await fetch(url)
    if (!res.ok) { console.error('[geocode] HTTP', res.status, res.statusText); return FAILED }
    const data = (await res.json()) as {
      status?: string
      error_message?: string
      results?: Array<{ geometry?: { location?: { lat: number; lng: number }; location_type?: string } }>
    }
    // Surface Google's exact denial reason (REQUEST_DENIED / OVER_QUERY_LIMIT /
    // referrer/IP/API restriction) — otherwise a key misconfig looks like silent
    // 'failed' rows. ZERO_RESULTS is normal and not logged as an error.
    if (data.status && data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
      console.error('[geocode] Google status', data.status, data.error_message ?? '')
    }
    if (data.status !== 'OK' || !data.results?.length) return FAILED
    const g = data.results[0].geometry
    const loc = g?.location
    if (!loc || typeof loc.lat !== 'number' || typeof loc.lng !== 'number') return FAILED
    return { precision: mapGoogleLocationType(g?.location_type), lat: loc.lat, lng: loc.lng }
  } catch (err) {
    console.error('[geocode] fetch failed', err)
    return FAILED
  }
}

const MAX_SHORT_LINK_HOPS = 5
const SHORT_LINK_TIMEOUT_MS = 8_000

/** Hosts a Google Maps short link legitimately redirects through. Every hop is
 *  checked, so a short link cannot bounce the server to another host (SSRF). */
export function isGoogleMapsHost(host: string): boolean {
  const h = host.toLowerCase()
  return h === 'maps.app.goo.gl' || h === 'goo.gl' ||
    /^(www\.|maps\.)?google\.(com|[a-z]{2}|com\.[a-z]{2}|co\.[a-z]{2})$/.test(h)
}

// Follow a maps.app.goo.gl / goo.gl/maps redirect and try to extract coords
// from the final URL. Returns a ParsedMapsLink ('coords' | 'none'). Redirects
// are followed by hand — https only, Google hosts only, at most
// MAX_SHORT_LINK_HOPS — never with redirect: 'follow'.
export async function resolveMapsShortLink(shortUrl: string): Promise<ParsedMapsLink> {
  try {
    let url = new URL(shortUrl)
    for (let hop = 0; hop <= MAX_SHORT_LINK_HOPS; hop++) {
      if (url.protocol !== 'https:' || url.username || url.password || !isGoogleMapsHost(url.hostname)) return { kind: 'none' }
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(SHORT_LINK_TIMEOUT_MS) })
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
      if (!location) {
        const parsed = parseMapsLink(url.toString())
        return parsed.kind === 'coords' ? parsed : { kind: 'none' }
      }
      const next = new URL(location, url)
      // A coords-bearing target is all we need — parse it without fetching.
      const parsed = parseMapsLink(next.toString())
      if (parsed.kind === 'coords') return parsed
      url = next
    }
    return { kind: 'none' }
  } catch (err) {
    console.error('[geocode] short-link resolve failed', err)
    return { kind: 'none' }
  }
}
