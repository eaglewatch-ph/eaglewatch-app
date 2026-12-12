// lib/showcase/sectors.ts
// Canonical client sectors — mirrors the marketing site's content.ts list 1:1
// so /industries/<sector> pages and the per-sector logo overlay agree. Imported
// by the admin tagger, the create/update actions (validation), and the public feed.
export const SECTORS = [
  'Commercial', 'Residential', 'Retail', 'Industrial',
  'Healthcare', 'Education', 'Hospitality', 'Logistics',
] as const

export type Sector = (typeof SECTORS)[number]

// pre-built for O(1) membership checks in sanitizeSectors
const VALID = new Set<string>(SECTORS)

/** Keep only canonical sectors, dedupe, and return them in canonical order. */
export function sanitizeSectors(input: string[]): Sector[] {
  if (!Array.isArray(input)) return []
  const picked = new Set(input.filter((s) => VALID.has(s)))
  return SECTORS.filter((s) => picked.has(s))
}
