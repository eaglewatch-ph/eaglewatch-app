// lib/demand/city-rules.ts
//
// Display-time normalization and section/ordering rules. After the
// 4-tier area migration (2026-05-06) `detachments.area` IS the section,
// so `sectionForCluster` is effectively an identity — kept as a helper
// for API compatibility and so future callers don't have to relearn the
// shape if a section ever needs to differ from area.

export type DemandSection = 'NCR' | 'Luzon' | 'Visayas' | 'Mindanao'

const CITY_ALIASES: Record<string, string> = {
  // Quezon City aliases — Cubao / Novaliches / Timog / Fairview are
  // QC districts but the DB still stores them as standalone city values.
  // Leaving them un-aliased so the dropdown can offer them as-is; if the
  // user later wants them merged into Quezon City, add entries here.
  'QC': 'Quezon City',
  'Quezon City': 'Quezon City',
}

export function normalizeCity(raw: string | null | undefined): string {
  const s = (raw ?? '').trim()
  if (!s) return ''
  return CITY_ALIASES[s] ?? s
}

const NCR_ORDER: string[] = [
  'Quezon City',
  'Cubao',
  'Novaliches',
  'Timog',
  'Fairview',
  'Manila',
  'Libis',
  'Eastwood',
  'Ortigas',
  'Mandaluyong',
  'Pasig',
  'San Juan',
  'Marikina',
  'Makati',
  'Taguig',
  'Pasay',
  'Muntinlupa',
  'Alabang',
  'Paranaque',
]

const LUZON_ORDER: string[] = [
  'Ilocos',
  'Pangasinan',
  'Baguio',
  'Subic',
  'Zambales',
  'Cabanatuan',
  'Tarlac',
  'Pampanga',
  'Bulacan',
  'Antipolo',
  'Rodriguez',
  'Pililia',
  'Rizal',
  'Tuguegarao',
  'Batangas',
  'Laguna',
  'Cavite',
]

const VISAYAS_ORDER: string[] = [
  'Cebu',
  'Iloilo',
  'Tacloban',
  'Dumaguete',
  'Bacolod',
]

const MINDANAO_ORDER: string[] = [
  'Cagayan De Oro',
  'Davao',
  'General Santos',
  'Cotabato',
]

// After the 4-tier area migration, area IS the section. Helper kept so
// existing call sites that pass (area, city) still work without rewrite.
export function sectionForCluster(
  area: DemandSection,
  _normalizedCity: string,
): DemandSection {
  return area
}

// Returns the city order array used to sort cities within a section.
// Cities in the explicit list sort first by their listed index; unlisted
// cities sort alphabetically at the end.
export function cityOrderFor(section: DemandSection): string[] {
  if (section === 'NCR') return NCR_ORDER
  if (section === 'Luzon') return LUZON_ORDER
  if (section === 'Visayas') return VISAYAS_ORDER
  return MINDANAO_ORDER
}

// Sort key: lower numbers come first. Listed cities get their index;
// unlisted cities get a large constant to push them to the end. To break
// ties between two unlisted cities, the caller compares city names.
export function cityRank(section: DemandSection, normalizedCity: string): number {
  const order = cityOrderFor(section)
  const idx = order.indexOf(normalizedCity)
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx
}
