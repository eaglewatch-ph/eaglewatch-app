// lib/store-shifts/ps-store-filters.ts
//
// Pure filter logic for the Planet Sports Store-shifts "Store list" — no
// React. Mirrors the shape of store-filters.ts (McDonald's) but is NOT that
// module reshaped: PS's filter dimensions are genuinely different (area,
// brand, sa, issuesOnly, q — no region/shift/hours; PS is day-only and
// carries a brand dimension McDo doesn't have). Extracted so the URL-binding
// layer in PsStoreShiftsClient can stay a thin wrapper: parse from
// URLSearchParams, filter in-memory, write back only the params that differ
// from default (a clean view = a clean URL).
//
// Sorting is deliberately left where it is (inline in PsStoreShiftsClient) —
// PS's comparator differs from McDo's (localeCompare on raw, non-lowercased
// strings, no name tiebreak) and this module is not changing that behaviour.

import type { StoreRollup } from './manpower-rollup'

export interface PsStoreListFilters {
  /** 'all' | an exact region/area string (data-driven, not a fixed enum). */
  area: string
  /** 'all' | an exact brand string (data-driven; 'Other' matches `brand: null`). */
  brand: string
  /** 'all' | 'none' (unassigned) | an exact SA full_name. */
  sa: string
  issuesOnly: boolean
  /** Only stores in the window-coverage problem set — `nowindow=1`; set by the coverage note's Show stores. */
  noWindowOnly: boolean
  q: string
}

export const DEFAULT_PS_FILTERS: PsStoreListFilters = {
  area: 'all',
  brand: 'all',
  sa: 'all',
  issuesOnly: false,
  noWindowOnly: false,
  q: '',
}

/** Every URL key applyPsStoreFilters can write (plus `page`, owned by the list). */
export const PS_STORE_FILTER_KEYS = ['q', 'area', 'brand', 'sa', 'issues', 'nowindow'] as const

/**
 * `area` and `brand` come from the data (client-specific regions/brands),
 * not a fixed enum, so they can't be validated against an allow-list here —
 * any string is accepted as-is. An unknown value just matches zero stores,
 * which is safe at THIS layer. The UI still has to degrade sanely though: a
 * `<select>` whose `value` isn't among its `<option>`s renders blank, not
 * "All areas" — so the CLIENT (where the real option list is known) must
 * fall back to 'all' for an area/brand that isn't currently a valid option,
 * rather than rendering a blank control. See PsStoreShiftsClient.
 */
export function parsePsStoreFilters(sp: URLSearchParams): PsStoreListFilters {
  return {
    area: sp.get('area') ?? DEFAULT_PS_FILTERS.area,
    brand: sp.get('brand') ?? DEFAULT_PS_FILTERS.brand,
    sa: sp.get('sa') ?? DEFAULT_PS_FILTERS.sa,
    issuesOnly: sp.get('issues') === '1',
    noWindowOnly: sp.get('nowindow') === '1',
    q: sp.get('q') ?? DEFAULT_PS_FILTERS.q,
  }
}

/** Mutates `sp`: sets a param when it differs from default, deletes it when
 *  it doesn't — so a filter at its default value never appears in the URL. */
export function applyPsStoreFilters(sp: URLSearchParams, f: PsStoreListFilters): void {
  if (f.area === DEFAULT_PS_FILTERS.area) sp.delete('area')
  else sp.set('area', f.area)

  if (f.brand === DEFAULT_PS_FILTERS.brand) sp.delete('brand')
  else sp.set('brand', f.brand)

  if (f.sa === DEFAULT_PS_FILTERS.sa) sp.delete('sa')
  else sp.set('sa', f.sa)

  if (f.issuesOnly === DEFAULT_PS_FILTERS.issuesOnly) sp.delete('issues')
  else sp.set('issues', '1')

  if (f.noWindowOnly === DEFAULT_PS_FILTERS.noWindowOnly) sp.delete('nowindow')
  else sp.set('nowindow', '1')

  if (f.q === DEFAULT_PS_FILTERS.q) sp.delete('q')
  else sp.set('q', f.q)
}

export function psHasActiveFilters(f: PsStoreListFilters): boolean {
  return (
    f.area !== DEFAULT_PS_FILTERS.area ||
    f.brand !== DEFAULT_PS_FILTERS.brand ||
    f.sa !== DEFAULT_PS_FILTERS.sa ||
    f.issuesOnly !== DEFAULT_PS_FILTERS.issuesOnly ||
    f.noWindowOnly !== DEFAULT_PS_FILTERS.noWindowOnly ||
    f.q !== DEFAULT_PS_FILTERS.q
  )
}

/** Moved verbatim from PsStoreShiftsClient's inline `storeHasFlag`. */
export function psStoreHasFlag(s: StoreRollup): boolean {
  return s.basis === 'none' || s.dayDrift || s.nightDrift || s.slotsFilled < s.slotsTotal
}

/** `noWindowIds` is `windowCoverage(...).problem` — required, so a caller that forgets it is a type error, not an empty list. */
export function filterPsStores(stores: StoreRollup[], f: PsStoreListFilters, noWindowIds: ReadonlySet<string>): StoreRollup[] {
  const needle = f.q.trim().toLowerCase()
  return stores.filter((s) => {
    if (f.area !== 'all' && s.region !== f.area) return false
    if (f.brand !== 'all' && (s.brand ?? 'Other') !== f.brand) return false
    // 'none' = unassigned; otherwise exact per-person name membership — same
    // semantics as McDo's SA filter (lib/store-shifts/store-filters.ts).
    if (f.sa === 'none' && s.saRefs.length > 0) return false
    if (f.sa !== 'all' && f.sa !== 'none' && !s.saRefs.some((r) => r.name === f.sa)) return false
    if (f.issuesOnly && !psStoreHasFlag(s)) return false
    if (f.noWindowOnly && !noWindowIds.has(s.id)) return false
    if (needle) {
      const saHay = s.saRefs.map((r) => r.name).join(' ')
      const hay = `${s.name} ${s.city ?? ''} ${s.brand ?? ''} ${s.region} ${saHay}`.toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })
}

/**
 * The active store-list filters in words, for the print masthead — so a
 * printed list says which slice of the stores it is. Empty = no filters.
 */
export function describePsStoreFilters(f: PsStoreListFilters): string[] {
  const out: string[] = []
  if (f.area !== DEFAULT_PS_FILTERS.area) out.push(f.area)
  if (f.brand !== DEFAULT_PS_FILTERS.brand) out.push(`Brand: ${f.brand}`)
  if (f.sa !== DEFAULT_PS_FILTERS.sa) out.push(f.sa === 'none' ? 'No SA assigned' : `SA: ${f.sa}`)
  if (f.issuesOnly) out.push('Issues only')
  if (f.noWindowOnly) out.push('No duty window')
  if (f.q.trim()) out.push(`Search "${f.q.trim()}"`)
  return out
}
