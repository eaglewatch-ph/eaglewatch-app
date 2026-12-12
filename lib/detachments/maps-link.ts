// Pure parser for user-pasted Google Maps references. Handles the formats users
// actually paste (raw coords, @-path, ?q=, !3d!4d), flags short links that need
// a server-side redirect-follow, and rejects place URLs with no coordinates.
// NO 'use server' — safe to import anywhere.

export type ParsedMapsLink =
  | { kind: 'coords'; lat: number; lng: number }
  | { kind: 'short-link'; url: string }
  | { kind: 'none' }

const SHORT_LINK = /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps)\//i

function valid(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
}

function coords(lat: number, lng: number): ParsedMapsLink {
  return valid(lat, lng) ? { kind: 'coords', lat, lng } : { kind: 'none' }
}

export function parseMapsLink(raw: string): ParsedMapsLink {
  const input = (raw ?? '').trim()
  if (!input) return { kind: 'none' }

  // Bare "lat,lng"
  const bare = input.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/)
  if (bare) return coords(parseFloat(bare[1]), parseFloat(bare[2]))

  if (SHORT_LINK.test(input)) return { kind: 'short-link', url: input }

  // !3d<lat>!4d<lng>
  const embed = input.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
  if (embed) return coords(parseFloat(embed[1]), parseFloat(embed[2]))

  // @lat,lng (path)
  const at = input.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/)
  if (at) return coords(parseFloat(at[1]), parseFloat(at[2]))

  // ?q=lat,lng or &query=lat,lng or ll=lat,lng
  const q = input.match(/[?&](?:q|query|ll)=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/)
  if (q) return coords(parseFloat(q[1]), parseFloat(q[2]))

  return { kind: 'none' }
}
