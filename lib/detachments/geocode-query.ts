// Pure helpers for building a clean Google-geocode query from a detachment's
// messy address fields, and for classifying a detachment as ungeocodable
// (roving/mobile with no fixed address). NO 'use server' — safe everywhere.

export type GeocodePrecision = 'rooftop' | 'range' | 'approximate' | 'manual' | 'failed'

export interface GeocodableDetachment {
  name: string
  address_1: string | null
  city: string | null
  area: string | null
}

const ROVING_NAME = /\b(roving|mobile|reliever|pool|flexible)\b/i

// Roving/mobile posts have no fixed location; only treat them as ungeocodable
// when they also lack a street address to anchor on.
export function isUngeocodable(d: GeocodableDetachment): boolean {
  const hasStreet = !!(d.address_1 && d.address_1.trim())
  return !hasStreet && ROVING_NAME.test(d.name ?? '')
}

function clean(s: string): string {
  return s
    .replace(/\bNone\b/gi, '')        // literal "None" tokens
    .replace(/\s*,\s*(,\s*)+/g, ', ') // collapse ", ," runs
    .replace(/\s*,\s*$/g, '')         // trailing comma
    .replace(/^\s*,\s*/g, '')         // leading comma
    .replace(/\s+/g, ' ')             // collapse whitespace
    .trim()
}

function alreadyContains(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.trim().toLowerCase())
}

// Build the address string sent to Google. Prefers the street address; falls
// back to name + city. Appends city only when not already present, drops a
// literal "Unknown" city, strips junk, and always suffixes ", Philippines".
export function buildGeocodeQuery(d: GeocodableDetachment): string {
  const parts: string[] = []
  const street = d.address_1 && d.address_1.trim() ? clean(d.address_1) : ''
  parts.push(street || (d.name ?? '').trim())

  const city = (d.city ?? '').trim()
  const acc = () => parts.join(', ')
  if (city && city.toLowerCase() !== 'unknown' && !alreadyContains(acc(), city)) {
    parts.push(city)
  }
  // `area` (the coarse 4-bucket NCR/Luzon/Visayas/Mindanao field) is intentionally
  // NOT appended — it adds noise, not precision. `components=country:PH` already
  // scopes the geocode to the Philippines.

  parts.push('Philippines')
  return clean(parts.filter(Boolean).join(', '))
}

// --- Places Text Search helpers ---------------------------------------------
// The Geocoding API is address-first and returns 'approximate' for most of our
// branded posts (McDonald's branches, Foot Locker stores, named towers/condos),
// because the messy address fields don't pin a rooftop. Those sites ARE precise
// points that Google knows by *establishment name*, which the Places "Text
// Search" endpoint resolves. These pure helpers build the Places query and guard
// against confidently accepting a wrong same-named business far away.

// Expand a leading "Mcdo"/"McDo" token to "McDonald's" so Places matches the
// official branch name. Only the whole leading brand token is rewritten.
export function normalizeBrand(name: string): string {
  return name.replace(/^mcdo\b\.?\s*/i, "McDonald's ")
}

// Build the establishment-first query for Places Text Search: the (brand-
// normalized) NAME leads, then city (if not already present, dropping a literal
// "Unknown"), then ", Philippines". Unlike buildGeocodeQuery this ignores the
// street address — for a named POI the name is the stronger signal.
export function buildPlacesQuery(d: GeocodableDetachment): string {
  const parts: string[] = [normalizeBrand((d.name ?? '').trim())]
  const city = (d.city ?? '').trim()
  if (city && city.toLowerCase() !== 'unknown' && !alreadyContains(parts.join(', '), city)) {
    parts.push(city)
  }
  parts.push('Philippines')
  return clean(parts.filter(Boolean).join(', '))
}

// Brand / structural words that never localize a result — excluded when looking
// for a distinctive locality token in the detachment name.
const GENERIC_TOKENS = new Set([
  'mcdo', 'mcdonald', 'mcdonalds', 'foot', 'locker', 'footlocker', 'footwear',
  'xpress', 'the', 'and', 'branch', 'store', 'mall', 'drive', 'thru', 'inc',
  'corp', 'corporation', 'company', 'road', 'street', 'ave', 'avenue', 'cor',
  'corner', 'st', 'sm', 'ph',
])

function tokenize(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
}

// Confidence guard for a Places hit. Accepts only when the detachment's city OR
// one of its distinctive name tokens appears in the result's formatted ADDRESS
// (never its name). This is what stops a "Majestic" hotel in Manila from
// satisfying a "Majestic Solar" site in Cavite — the shared word is the
// establishment identity (in the result name), not a shared locality.
export function placesResultMatches(
  d: { name: string; city: string | null },
  resultFormattedAddress: string,
): boolean {
  const addr = (resultFormattedAddress ?? '').toLowerCase()
  if (!addr) return false

  const city = (d.city ?? '').trim().toLowerCase()
  if (city && city !== 'unknown' && addr.includes(city)) return true

  const distinctive = tokenize(d.name ?? '').filter(
    (t) => t.length >= 4 && !GENERIC_TOKENS.has(t),
  )
  return distinctive.some((t) => addr.includes(t))
}

// Google geometry.location_type -> our precision enum (defensive default).
export function mapGoogleLocationType(t: string | undefined): GeocodePrecision {
  switch (t) {
    case 'ROOFTOP': return 'rooftop'
    case 'RANGE_INTERPOLATED': return 'range'
    default: return 'approximate' // GEOMETRIC_CENTER, APPROXIMATE, unknown
  }
}
