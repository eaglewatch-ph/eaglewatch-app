// Region ("detachments.area", shown as stored) and McDo-group (mcdo_stores.region)
// facets for the territory map. Options come from the data, never a hard-coded list.

import type { RegionGroup } from './clients'
import type { FacetFilter, FacetOption, TerritoryStore } from './types'

const ALL_PARAM = 'all'
const NONE_PARAM = 'none'

/** Trimmed facet value, or null for null / blank. */
export function normalizeFacetValue(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function facetOptions(
  values: readonly (string | null | undefined)[],
  labels: { all: string; none: string },
  group?: RegionGroup,
): FacetOption[] {
  const counts = new Map<string, number>()
  let none = 0
  for (const raw of values) {
    const v = normalizeFacetValue(raw)
    if (v === null) none += 1
    else counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  const options: FacetOption[] = [
    { value: ALL_PARAM, label: labels.all, filter: { kind: 'all' }, count: values.length },
  ]
  for (const v of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
    if (v === group?.value) continue // the grouped option below holds these stores: no duplicate value
    options.push({ value: v, label: v, filter: { kind: 'value', value: v }, count: counts.get(v) ?? 0 })
  }
  if (group) {
    const filter: FacetFilter = { kind: 'outside', value: group.value, excluded: group.excluded }
    const count = values.filter((v) => matchesFacet(v, filter)).length
    if (count > 0 || !group.hideWhenEmpty) options.push({ value: group.value, label: group.label, filter, count })
  }
  if (none > 0) options.push({ value: NONE_PARAM, label: labels.none, filter: { kind: 'none' }, count: none })
  return options
}

/** "All", each area as stored (sorted), the client's grouped option, then "No region" when some store has none. */
export function regionOptions(stores: readonly Pick<TerritoryStore, 'area'>[], group?: RegionGroup): FacetOption[] {
  return facetOptions(
    stores.map((s) => s.area),
    { all: 'All', none: 'No region' },
    group,
  )
}

/** Optional second filter: McDo group (NORTH / SOUTH / VISMIN as stored). */
export function groupOptions(stores: readonly Pick<TerritoryStore, 'storeRegion'>[]): FacetOption[] {
  return facetOptions(
    stores.map((s) => s.storeRegion),
    { all: 'All groups', none: 'No group' },
  )
}

export function matchesFacet(value: string | null | undefined, filter: FacetFilter): boolean {
  if (filter.kind === 'all') return true
  // The raw value, as `regionForArea` compares it: the Dashboard and this group must pick the same stores.
  if (filter.kind === 'outside') return value == null || !filter.excluded.includes(value)
  const v = normalizeFacetValue(value)
  return filter.kind === 'none' ? v === null : v === filter.value
}

export function filterStoresByFacets<S extends TerritoryStore>(
  stores: readonly S[],
  region: FacetFilter,
  group: FacetFilter = { kind: 'all' },
): S[] {
  return stores.filter((s) => matchesFacet(s.area, region) && matchesFacet(s.storeRegion, group))
}

/** Reads a `?region=` style param against the available options; unknown -> All. */
export function facetFilterFromParam(param: string | null | undefined, options: readonly FacetOption[]): FacetFilter {
  if (!param || param === ALL_PARAM) return { kind: 'all' }
  const byValue = options.find((o) => (o.filter.kind === 'value' || o.filter.kind === 'outside') && o.value === param)
  if (byValue) return byValue.filter
  if (param === NONE_PARAM && options.some((o) => o.filter.kind === 'none')) return { kind: 'none' }
  return { kind: 'all' }
}

export function facetFilterToParam(filter: FacetFilter): string {
  if (filter.kind === 'all') return ALL_PARAM
  if (filter.kind === 'none') return NONE_PARAM
  return filter.value
}
