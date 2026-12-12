// lib/accessibility/address-fix.ts
//
// Classification for the Travel Grades address-fix worklist
// (?tab=travel&view=addresses). Pure — no server deps — importable from the
// loader, the client tab, the export route, and vitest alike.
//
// A home is "routable" when it has coordinates at rooftop/range precision
// (the same PRECISE_PRECISIONS gate the road-router uses). Every other
// assigned guard's home lands in exactly ONE category below, ordered by fix
// cost: free (just run the geocoder) -> cheap teachable HR fix -> full
// address rewrite -> dismissed.

import { PRECISE_PRECISIONS } from './travel-verify'

export type AddressFixCategory =
  | 'never_geocoded'   // no coords, never attempted, has a city — free
  | 'no_city'          // city blank — HR: complete the address
  | 'province_as_city' // city field holds a province — HR: real city
  | 'unresolvable'     // Google can't do better than a centroid — HR: rewrite
  | 'dismissed'        // admin marked can't-fix (e.g. rural, no street exists)

/** Fix-cost display order — sections, export ordering, and counts all use it. */
export const ADDRESS_FIX_CATEGORIES: readonly AddressFixCategory[] = [
  'never_geocoded', 'no_city', 'province_as_city', 'unresolvable', 'dismissed',
]

export const ADDRESS_FIX_META: Record<AddressFixCategory, { label: string; fix: string }> = {
  never_geocoded: {
    label: 'Not looked up yet',
    fix: 'No HR work: find the home on the map.',
  },
  no_city: {
    label: 'No city on file',
    fix: 'Complete the address: add the city/municipality.',
  },
  province_as_city: {
    label: 'Province typed as city',
    fix: 'The city field holds a province — enter the actual city/municipality.',
  },
  unresolvable: {
    label: "Address can't be found",
    fix: 'The map cannot pin this address — re-take it with the guard (house no., street, barangay, city).',
  },
  dismissed: {
    label: "Can't be fixed",
    fix: 'Marked unfixable by an admin — no further HR action.',
  },
}

// The 82 PH provinces plus values that are province-level for pin purposes:
// legacy names (Compostela Valley, Maguindanao, Western Samar, North Cotabato)
// and Metro Manila (a region, but equally centroid-guaranteed in a city field).
// Matching is EXACT on the normalized value — "Quezon City" never matches
// "Quezon", "Cebu City" never matches "Cebu".
const PH_PROVINCES: readonly string[] = [
  'Abra', 'Agusan del Norte', 'Agusan del Sur', 'Aklan', 'Albay', 'Antique',
  'Apayao', 'Aurora', 'Basilan', 'Bataan', 'Batanes', 'Batangas', 'Benguet',
  'Biliran', 'Bohol', 'Bukidnon', 'Bulacan', 'Cagayan', 'Camarines Norte',
  'Camarines Sur', 'Camiguin', 'Capiz', 'Catanduanes', 'Cavite', 'Cebu',
  'Cotabato', 'Davao de Oro', 'Davao del Norte', 'Davao del Sur',
  'Davao Occidental', 'Davao Oriental', 'Dinagat Islands', 'Eastern Samar',
  'Guimaras', 'Ifugao', 'Ilocos Norte', 'Ilocos Sur', 'Iloilo', 'Isabela',
  'Kalinga', 'La Union', 'Laguna', 'Lanao del Norte', 'Lanao del Sur',
  'Leyte', 'Maguindanao del Norte', 'Maguindanao del Sur', 'Marinduque',
  'Masbate', 'Misamis Occidental', 'Misamis Oriental', 'Mountain Province',
  'Negros Occidental', 'Negros Oriental', 'Northern Samar', 'Nueva Ecija',
  'Nueva Vizcaya', 'Occidental Mindoro', 'Oriental Mindoro', 'Palawan',
  'Pampanga', 'Pangasinan', 'Quezon', 'Quirino', 'Rizal', 'Romblon', 'Samar',
  'Sarangani', 'Siquijor', 'Sorsogon', 'South Cotabato', 'Southern Leyte',
  'Sultan Kudarat', 'Sulu', 'Surigao del Norte', 'Surigao del Sur', 'Tarlac',
  'Tawi-Tawi', 'Zambales', 'Zamboanga del Norte', 'Zamboanga del Sur',
  'Zamboanga Sibugay',
  // Legacy / pseudo-province values seen in address data:
  'Compostela Valley', 'Maguindanao', 'Western Samar', 'North Cotabato',
  'Metro Manila',
]

/** Lowercase, trim, collapse internal whitespace, strip a trailing "province". */
function normalizeCity(raw: string | null | undefined): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ province$/, '')
}

const PROVINCE_SET: ReadonlySet<string> = new Set(PH_PROVINCES.map((p) => normalizeCity(p)))

export type AddressFixInput = {
  hasHomeCoords: boolean
  /** employees.geocode_precision — null means the geocoder NEVER ran (it
   *  always writes a precision, even 'failed'). */
  homePrecision: string | null
  city: string | null
  /** employees.address_fix_dismissed_at */
  dismissedAt: string | null
}

/**
 * One category per blocked home; null for routable homes (not on the list).
 *
 * Order matters: routability first (a dismissed row that later geocodes
 * rooftop leaves the worklist entirely — implicit un-dismiss), then the
 * dismissal flag, then the fix categories by specificity.
 */
export function classifyAddressFix(input: AddressFixInput): AddressFixCategory | null {
  if (input.hasHomeCoords && PRECISE_PRECISIONS.has(input.homePrecision ?? '')) return null
  if (input.dismissedAt) return 'dismissed'

  const city = normalizeCity(input.city)
  const neverAttempted = !input.hasHomeCoords && input.homePrecision === null
  if (neverAttempted && city !== '') return 'never_geocoded'
  if (city === '') return 'no_city'
  if (PROVINCE_SET.has(city)) return 'province_as_city'
  return 'unresolvable'
}
