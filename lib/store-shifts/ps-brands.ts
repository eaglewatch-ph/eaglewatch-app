// lib/store-shifts/ps-brands.ts
// Curated brand matcher for Planet Sports detachment names. Brand is derived
// in code (owner decision 2026-07-02, spec §4.4) — no schema change. First
// contains-match on the normalized name wins; order matters where a name
// could contain two patterns (none do today, but keep specific before broad).
// Unmatched names fall back to 'Other'. Unit-locked against all 61 live names.

const CURATED: Array<[pattern: string, brand: string]> = [
  ['foot locker', 'Foot Locker'],
  ['footlocker', 'Foot Locker'],
  ['footwear xpress', 'Footwear Xpress'],
  ['sports warehouse', 'Sports Warehouse'],
  ['sports direct', 'Sports Direct'],
  ['planet sports', 'Planet Sports'],
  ['skechers', 'Skechers'],
  ['abercrombie', 'Abercrombie & Fitch'],
  ['hollister', 'Hollister'],
  ['converse', 'Converse'],
  ['new balance', 'New Balance'],
]

export function brandForPsName(name: string): string {
  const n = name.toLowerCase().replace(/\s+/g, ' ').trim()
  for (const [pattern, brand] of CURATED) {
    if (n.includes(pattern)) return brand
  }
  if (n.startsWith('ps ')) return 'Planet Sports' // e.g. "PS Circuit Makati"
  return 'Other'
}
