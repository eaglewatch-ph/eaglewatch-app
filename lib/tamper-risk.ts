// Heuristic checks that surface possibly-tampered sound-off submissions.
// We can't make this airtight from JS — a determined guard can fake almost
// anything client-side — but cheap red-flag signals (no GPS, GPS outside
// the Philippines, no photo on a duty entry) catch the easy cases and
// give admins a triage column to review.

export type TamperRiskLevel = 'high' | 'medium'

export type TamperRisk = {
  level: TamperRiskLevel
  reasons: string[]
}

const PH_LAT_MIN = 4
const PH_LAT_MAX = 22
const PH_LNG_MIN = 116
const PH_LNG_MAX = 128

export function computeTamperRisk(input: {
  latitude: number | null | undefined
  longitude: number | null | undefined
  photoUrl: string | null | undefined
  // True for start/end of duty entries — i.e. anything that is supposed to
  // be a live photo from the post. Day-off submissions are excluded.
  isOnDuty: boolean
}): TamperRisk | null {
  if (!input.isOnDuty) return null

  const reasons: string[] = []
  let level: TamperRiskLevel = 'medium'

  if (input.latitude == null || input.longitude == null) {
    reasons.push('No GPS captured')
    level = 'high'
  } else if (
    input.latitude  < PH_LAT_MIN || input.latitude  > PH_LAT_MAX ||
    input.longitude < PH_LNG_MIN || input.longitude > PH_LNG_MAX
  ) {
    reasons.push(`GPS outside Philippines (${input.latitude.toFixed(3)}, ${input.longitude.toFixed(3)})`)
    level = 'high'
  }

  if (!input.photoUrl) {
    reasons.push('No photo on record')
  }

  return reasons.length > 0 ? { level, reasons } : null
}
