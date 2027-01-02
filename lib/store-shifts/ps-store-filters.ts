// lib/store-shifts/ps-store-filters.ts
//
// The Planet Sports store filters as the old Dashboard store list wrote them to the address. Pure, no React. Not
// store-filters.ts reshaped: Planet Sports has area and brand, and no shift or length (day-only). Read by the forward of
// old links to Territories and by the PDF route; filterPsStores / psStoreHasFlag also back the Territories list.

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

/** `area` and `brand` come from the data, so any string is accepted here; an unknown value matches no store. */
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
