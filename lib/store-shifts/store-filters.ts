// lib/store-shifts/store-filters.ts
//
// Pure filter/sort logic for the McDonald's Store-shifts "Store list" — no
// React. Extracted so the URL-binding layer in StoreShiftsClient can stay a
// thin wrapper: parse from URLSearchParams, filter/sort in-memory, write back
// only the params that differ from default (a clean view = a clean URL).

import type { StoreRollup, DqItem } from './manpower-rollup'

export type SortKey = 'name' | 'region' | 'sa' | 'day' | 'night' | 'reliever' | 'coverage'

export interface StoreListFilters {
  region: 'all' | 'NCR' | 'Region 3'
  shift: 'all' | 'day' | 'night'
  hours: 'all' | number
  /** 'all' | 'none' (unassigned) | an exact SA full_name */
  sa: string
  issuesOnly: boolean
  /** Only stores in the window-coverage problem set — `nowindow=1`; set by the coverage note's Show stores. */
  noWindowOnly: boolean
  q: string
}

export const DEFAULT_STORE_FILTERS: StoreListFilters = {
  region: 'all',
  shift: 'all',
  hours: 'all',
  sa: 'all',
  issuesOnly: false,
  noWindowOnly: false,
  q: '',
}

/** Every URL key applyStoreFilters can write — the store list's owned keys
 *  (plus `page`). The URL key for shift length is `hrs`; `hours` is only the
 *  TS property. Asserted against the writer in list-url-state.test.ts. */
export const STORE_FILTER_KEYS = ['q', 'region', 'sa', 'shift', 'hrs', 'issues', 'nowindow'] as const

const VALID_REGIONS = new Set<StoreListFilters['region']>(['NCR', 'Region 3'])
const VALID_SHIFTS = new Set<StoreListFilters['shift']>(['day', 'night'])

/**
 * Defensive by design: an unknown/garbage `region`/`shift`, or a non-numeric
 * `hrs` (a hand-edited or stale deep link), degrades to the default rather
 * than silently emptying the table — mirrors the runtime-narrowing comment on
 * `filterFromMatrix` in StoreShiftsClient.
 */
export function parseStoreFilters(sp: URLSearchParams): StoreListFilters {
  const regionRaw = sp.get('region')
  const region: StoreListFilters['region'] =
    regionRaw && VALID_REGIONS.has(regionRaw as StoreListFilters['region'])
      ? (regionRaw as StoreListFilters['region'])
      : DEFAULT_STORE_FILTERS.region

  const shiftRaw = sp.get('shift')
  const shift: StoreListFilters['shift'] =
    shiftRaw && VALID_SHIFTS.has(shiftRaw as StoreListFilters['shift'])
      ? (shiftRaw as StoreListFilters['shift'])
      : DEFAULT_STORE_FILTERS.shift

  const hrsRaw = sp.get('hrs')
  let hours: StoreListFilters['hours'] = DEFAULT_STORE_FILTERS.hours
  if (hrsRaw != null) {
    const n = Number(hrsRaw)
    if (Number.isFinite(n) && n > 0) hours = n
  }

  const sa = sp.get('sa') ?? DEFAULT_STORE_FILTERS.sa
  const issuesOnly = sp.get('issues') === '1'
  const noWindowOnly = sp.get('nowindow') === '1'
  const q = sp.get('q') ?? DEFAULT_STORE_FILTERS.q

  return { region, shift, hours, sa, issuesOnly, noWindowOnly, q }
}

/** Mutates `sp`: sets a param when it differs from default, deletes it when
 *  it doesn't — so a filter at its default value never appears in the URL. */
export function applyStoreFilters(sp: URLSearchParams, f: StoreListFilters): void {
  if (f.region === DEFAULT_STORE_FILTERS.region) sp.delete('region')
  else sp.set('region', f.region)

  if (f.shift === DEFAULT_STORE_FILTERS.shift) sp.delete('shift')
  else sp.set('shift', f.shift)

  if (f.hours === DEFAULT_STORE_FILTERS.hours) sp.delete('hrs')
  else sp.set('hrs', String(f.hours))

  if (f.sa === DEFAULT_STORE_FILTERS.sa) sp.delete('sa')
  else sp.set('sa', f.sa)

  if (f.issuesOnly === DEFAULT_STORE_FILTERS.issuesOnly) sp.delete('issues')
  else sp.set('issues', '1')

  if (f.noWindowOnly === DEFAULT_STORE_FILTERS.noWindowOnly) sp.delete('nowindow')
  else sp.set('nowindow', '1')

  if (f.q === DEFAULT_STORE_FILTERS.q) sp.delete('q')
  else sp.set('q', f.q)
}

export function hasActiveFilters(f: StoreListFilters): boolean {
  return (
    f.region !== DEFAULT_STORE_FILTERS.region ||
    f.shift !== DEFAULT_STORE_FILTERS.shift ||
    f.hours !== DEFAULT_STORE_FILTERS.hours ||
    f.sa !== DEFAULT_STORE_FILTERS.sa ||
    f.issuesOnly !== DEFAULT_STORE_FILTERS.issuesOnly ||
    f.noWindowOnly !== DEFAULT_STORE_FILTERS.noWindowOnly ||
    f.q !== DEFAULT_STORE_FILTERS.q
  )
}

export function storeHasIssue(s: StoreRollup, dq: DqItem[]): boolean {
  return (
    s.dayDrift ||
    s.nightDrift ||
    (s.slotsTotal > 0 && s.slotsFilled < s.slotsTotal) ||
    dq.some((d) => d.detId === s.id)
  )
}

/** `noWindowIds` is `windowCoverage(...).problem` — required, so a caller that forgets it is a type error, not an empty list. */
export function filterStores(stores: StoreRollup[], dq: DqItem[], f: StoreListFilters, noWindowIds: ReadonlySet<string>): StoreRollup[] {
  const needle = f.q.trim().toLowerCase()
  return stores.filter((s) => {
    if (f.region !== 'all' && s.region !== f.region) return false
    if (f.shift === 'day' && s.dayHours == null) return false
    if (f.shift === 'night' && s.nightHours == null) return false
    if (f.hours !== 'all') {
      // Scope the length filter to the selected shift so a matrix-cell drill
      // (e.g. Region 3 · 12 Hrs · Nightshift) shows exactly that cell's stores.
      if (f.shift === 'day' && s.dayHours !== f.hours) return false
      if (f.shift === 'night' && s.nightHours !== f.hours) return false
      if (f.shift === 'all' && s.dayHours !== f.hours && s.nightHours !== f.hours) return false
    }
    // 'none' = unassigned; otherwise exact per-person name membership — the
    // identity the filter uses is the NAME (saRefs.name), same as before.
    if (f.sa === 'none' && s.saRefs.length > 0) return false
    if (f.sa !== 'all' && f.sa !== 'none' && !s.saRefs.some((r) => r.name === f.sa)) return false
    if (f.issuesOnly && !storeHasIssue(s, dq)) return false
    if (f.noWindowOnly && !noWindowIds.has(s.id)) return false
    if (
      needle &&
      !s.name.toLowerCase().includes(needle) &&
      !(s.city ?? '').toLowerCase().includes(needle) &&
      !s.saRefs.some((r) => r.name.toLowerCase().includes(needle))
    ) return false
    return true
  })
}

function sortVal(s: StoreRollup, sortKey: SortKey): string | number {
  switch (sortKey) {
    case 'region': return s.region
    case 'sa': return s.saRefs.length > 0 ? s.saRefs.map((r) => r.name).join(', ').toLowerCase() : '￿' // unassigned last (ascending)
    case 'day': return s.dayHours ?? -1
    case 'night': return s.nightHours ?? -1
    case 'reliever': return s.netRelieverTotal
    case 'coverage': return s.slotsTotal ? s.slotsFilled / s.slotsTotal : 2 // no-slot stores last
    default: return s.name.toLowerCase()
  }
}

export function sortStores(list: StoreRollup[], sortKey: SortKey, sortDir: 1 | -1): StoreRollup[] {
  return [...list].sort((a, b) => {
    const av = sortVal(a, sortKey)
    const bv = sortVal(b, sortKey)
    if (av < bv) return -1 * sortDir
    if (av > bv) return 1 * sortDir
    return a.name.localeCompare(b.name)
  })
}

/**
 * The active store-list filters in words, for the print masthead — so a
 * printed list says which slice of the stores it is. Empty = no filters.
 */
export function describeStoreFilters(f: StoreListFilters): string[] {
  const out: string[] = []
  if (f.region !== DEFAULT_STORE_FILTERS.region) out.push(f.region)
  if (f.shift !== DEFAULT_STORE_FILTERS.shift) out.push(f.shift === 'day' ? 'Day shift' : 'Night shift')
  if (f.hours !== DEFAULT_STORE_FILTERS.hours) out.push(`${f.hours}h shifts`)
  if (f.sa !== DEFAULT_STORE_FILTERS.sa) out.push(f.sa === 'none' ? 'No SA assigned' : `SA: ${f.sa}`)
  if (f.issuesOnly) out.push('Issues only')
  if (f.noWindowOnly) out.push('No duty window')
  if (f.q.trim()) out.push(`Search "${f.q.trim()}"`)
  return out
}
