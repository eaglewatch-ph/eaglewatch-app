// One store model and one filter predicate for the Territories list, its stores CSV and its PDF. Pure and client-safe:
// no clock, no I/O. Stores are joined to the roll-up by detachment id only, never by name.

import type { DqItem, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { filterPsStores, DEFAULT_PS_FILTERS } from '@/lib/store-shifts/ps-store-filters'
import { filterStores, DEFAULT_STORE_FILTERS } from '@/lib/store-shifts/store-filters'
import type { TerritoryClientConfig } from './clients'
import { haversineKm, type LatLng } from './geo'
import { facetFilterFromParam, facetFilterToParam, matchesFacet, normalizeFacetValue } from './region'
import { NO_REGION_KEY } from './stats'
import type { ClassifiedStore, FacetFilter, FacetOption, StoreAssignee, TerritoryRollup, TerritorySa } from './types'
import { assigneeKey } from './view'

export const NOT_IN_TERRITORIES_KEY = 'not_in_territories'

export type ListAssignee = StoreAssignee | { kind: 'not_in_territories' }

export interface TerritoryListStore {
  /** Detachment id. */
  id: string
  name: string
  code: string | null
  city: string | null
  area: string | null
  /** Empty for a store only the roll-up knows. */
  status: string
  /** McDo group. */
  storeRegion: string | null
  /** The Territories classifier's answer (with the proposal overlay in Proposed); never the saved SA name. */
  assignee: ListAssignee
  saEmployeeIds: string[]
  /** Straight-line km from the assigned SA's home; null unless that home is in the data. */
  km: number | null
  /** Null while the roll-up is loading, when it failed, or when it lacks this store. */
  roll: StoreRollup | null
  location: LatLng | null
  hasLocation: boolean
  /** Proposed mode: who covers it today, for a store the overlay moves. */
  movedFrom?: StoreAssignee
  /** An Unassigned or roll-up-only store's saved SA name, which no employee record backs. Shown, never linked. */
  savedSaName: string | null
}

export interface JoinOptions {
  /** Only needed for `km`. */
  sas?: readonly TerritorySa[]
  /** Proposed mode: store id -> who covers it today (`ProposalOverlay.moves`). */
  moves?: ReadonlyMap<string, StoreAssignee>
}

/**
 * `classified` = the page's stores (or `overlayProposal(...).stores`); `rollup` = null while it is loading.
 * A store only the roll-up knows is kept, as "not in territories".
 */
export function joinStores(
  classified: readonly ClassifiedStore[],
  rollup: TerritoryRollup | null,
  opts: JoinOptions = {},
): TerritoryListStore[] {
  const rolls = new Map((rollup?.ok ? rollup.stores : []).map((r) => [r.id, r]))
  const homes = new Map((opts.sas ?? []).map((s) => [s.employeeId, s.home]))
  const savedName = (roll: StoreRollup | null) =>
    roll?.saRefs.filter((r) => r.employeeId === null).map((r) => r.name).join('; ') || null

  const out: TerritoryListStore[] = classified.map(({ store, assignee }) => {
    const roll = rolls.get(store.detachmentId) ?? null
    const location = store.lat === null || store.lng === null ? null : { lat: store.lat, lng: store.lng }
    const home = assignee.kind === 'sa' ? (homes.get(assignee.employeeId) ?? null) : null
    // The classifier's flag wins over the assignee, as in the stats and the map legend.
    const listed: ListAssignee = store.needsReview ? { kind: 'needs_review' } : assignee
    const movedFrom = opts.moves?.get(store.detachmentId)
    return {
      id: store.detachmentId,
      name: store.name,
      code: store.storeCode,
      city: store.city,
      area: store.area,
      status: store.status,
      storeRegion: store.storeRegion,
      assignee: listed,
      saEmployeeIds: store.saEmployeeIds,
      km: home && location ? haversineKm(home, location) : null,
      roll,
      location,
      hasLocation: location !== null,
      ...(movedFrom ? { movedFrom } : {}),
      savedSaName: listed.kind === 'unassigned' ? savedName(roll) : null,
    }
  })

  const known = new Set(classified.map((c) => c.store.detachmentId))
  const extra = [...rolls.values()]
    .filter((r) => !known.has(r.id))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  for (const r of extra) {
    out.push({
      id: r.id,
      name: r.name,
      code: null,
      city: r.city,
      area: r.area,
      status: '',
      storeRegion: null,
      assignee: { kind: 'not_in_territories' },
      saEmployeeIds: [],
      km: null,
      roll: r,
      location: null,
      hasLocation: false,
      savedSaName: savedName(r),
    })
  }
  return out
}

/** Legend / eye / group key of a listed store (`assigneeKey`, plus the not-in-territories bucket). */
export function listStoreKey(s: TerritoryListStore): string {
  return s.assignee.kind === 'not_in_territories' ? NOT_IN_TERRITORIES_KEY : assigneeKey(s.assignee)
}

/** The SA names a store row shows: the assignee, or every assigned name on a needs-review store. */
export function storeSaNames(s: TerritoryListStore, saNames: ReadonlyMap<string, string>): string[] {
  const name = (id: string) => saNames.get(id) ?? 'Unknown SA'
  switch (s.assignee.kind) {
    case 'sa':
      return [name(s.assignee.employeeId)]
    case 'label':
      return [s.assignee.label]
    case 'needs_review':
      return s.saEmployeeIds.map(name)
    default:
      return []
  }
}

/**
 * The SA column of the Territories exports: what the screen names for the store. The roll-up lists every supervisor, so
 * a store only the roll-up knows names just those in the page's SA list (and any store can show a "Saved name").
 */
export function storeSaText(s: TerritoryListStore, saNames: ReadonlyMap<string, string>): string {
  if (s.savedSaName) return `Saved name: ${s.savedSaName}`
  if (s.assignee.kind === 'not_in_territories') {
    return (s.roll?.saRefs ?? []).flatMap((r) => (r.employeeId === null ? [] : (saNames.get(r.employeeId) ?? []))).join(', ')
  }
  return storeSaNames(s, saNames).join(', ')
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export interface TerritoryListFilters {
  region: FacetFilter
  /** McDonald's only. */
  group: FacetFilter
  /** Planet Sports only. */
  brand: 'all' | string
  /** McDonald's only, with `hours`. */
  shift: 'all' | 'day' | 'night'
  hours: 'all' | number
  issuesOnly: boolean
  noWindowOnly: boolean
  q: string
}

export const DEFAULT_LIST_FILTERS: TerritoryListFilters = {
  region: { kind: 'all' },
  group: { kind: 'all' },
  brand: 'all',
  shift: 'all',
  hours: 'all',
  issuesOnly: false,
  noWindowOnly: false,
  q: '',
}

export interface ListFilterOptions {
  /** `regionOptions(joinStores(...), client.regionGroup)`: every listed store, the roll-up's own included. */
  regions: readonly FacetOption[]
  /** `groupOptions(stores)`. */
  groups: readonly FacetOption[]
  /** The brand list once the roll-up is there (`listBrands`); null = not known yet, so any brand is kept. */
  brands: readonly string[] | null
}

/** The brand select's values, from the roll-up's stores. */
export function listBrands(stores: readonly StoreRollup[]): string[] {
  return [...new Set(stores.map((s) => s.brand ?? 'Other'))].sort((a, b) => a.localeCompare(b))
}

/** Reads `region, group, brand, shift, hrs, issues, nowindow, q`. Garbage, and a key this client does not use, give the default. */
export function parseListFilters(
  sp: URLSearchParams,
  client: TerritoryClientConfig,
  options: ListFilterOptions,
): TerritoryListFilters {
  const brand = client.hasBrandFacet ? (sp.get('brand') ?? 'all') : 'all'
  const shift = client.dayOnly ? null : sp.get('shift')
  const hrs = client.dayOnly ? Number.NaN : Number(sp.get('hrs'))
  return {
    region: facetFilterFromParam(sp.get('region'), options.regions),
    group: client.showGroupFacet ? facetFilterFromParam(sp.get('group'), options.groups) : { kind: 'all' },
    brand: brand === 'all' || (options.brands && !options.brands.includes(brand)) ? 'all' : brand,
    shift: shift === 'day' || shift === 'night' ? shift : 'all',
    hours: Number.isFinite(hrs) && hrs > 0 ? hrs : 'all',
    issuesOnly: sp.get('issues') === '1',
    noWindowOnly: sp.get('nowindow') === '1',
    q: sp.get('q') ?? '',
  }
}

/** Mutates `sp`: a default (or a filter this client lacks) is deleted, never written. Other keys are left alone. */
export function writeListFilters(sp: URLSearchParams, f: TerritoryListFilters, client: TerritoryClientConfig): void {
  const set = (key: string, value: string | null) => {
    if (value === null) sp.delete(key)
    else sp.set(key, value)
  }
  set('region', f.region.kind === 'all' ? null : facetFilterToParam(f.region))
  set('group', !client.showGroupFacet || f.group.kind === 'all' ? null : facetFilterToParam(f.group))
  set('brand', !client.hasBrandFacet || f.brand === 'all' ? null : f.brand)
  set('shift', client.dayOnly || f.shift === 'all' ? null : f.shift)
  set('hrs', client.dayOnly || f.hours === 'all' ? null : String(f.hours))
  set('issues', f.issuesOnly ? '1' : null)
  set('nowindow', f.noWindowOnly ? '1' : null)
  set('q', f.q === '' ? null : f.q)
}

/** The active filters in words, for the PDF's note. Empty = none. */
export function describeListFilters(f: TerritoryListFilters, client: TerritoryClientConfig): string[] {
  const out: string[] = []
  if (f.region.kind === 'value') out.push(f.region.value)
  else if (f.region.kind === 'outside') out.push(client.regionGroup.label)
  else if (f.region.kind === 'none') out.push('No region')
  if (client.showGroupFacet && f.group.kind !== 'all') {
    out.push(f.group.kind === 'none' ? 'No McDo group' : `McDo group ${facetFilterToParam(f.group)}`)
  }
  if (client.hasBrandFacet && f.brand !== 'all') out.push(`Brand: ${f.brand}`)
  if (!client.dayOnly && f.shift !== 'all') out.push(f.shift === 'day' ? 'Day shift' : 'Night shift')
  if (!client.dayOnly && f.hours !== 'all') out.push(`${f.hours}h shifts`)
  if (f.issuesOnly) out.push('Only with a problem')
  if (f.noWindowOnly) out.push('No shift times')
  if (f.q.trim()) out.push(`Search "${f.q.trim()}"`)
  return out
}

export interface ListContext {
  client: TerritoryClientConfig
  /** Employee id -> SA name, for every SA a store can be listed under. */
  saNames: ReadonlyMap<string, string>
  /** Null while loading. */
  rollup: TerritoryRollup | null
}

/**
 * The one predicate. Shift, length, problem, no-shift-times and brand are the Dashboard's own filter functions run on the
 * store's roll-up, so they cannot drift from it; they do nothing while the roll-up is missing (the screen disables them),
 * and a store the loaded roll-up lacks matches none of them.
 */
export function filterListStores(
  stores: readonly TerritoryListStore[],
  filters: TerritoryListFilters,
  ctx: ListContext,
): TerritoryListStore[] {
  const { client, rollup } = ctx
  const needle = filters.q.trim().toLowerCase()
  const noWindow = new Set(rollup?.ok ? rollup.noWindowIds : [])
  const shift = client.dayOnly ? 'all' : filters.shift
  const hours = client.dayOnly ? 'all' : filters.hours
  const brand = client.hasBrandFacet ? filters.brand : 'all'
  const rollFiltered = shift !== 'all' || hours !== 'all' || brand !== 'all' || filters.issuesOnly || filters.noWindowOnly

  const passesRoll = (roll: StoreRollup, dq: DqItem[]): boolean => {
    const own = { issuesOnly: filters.issuesOnly, noWindowOnly: filters.noWindowOnly }
    return client.dayOnly
      ? filterPsStores([roll], { ...DEFAULT_PS_FILTERS, ...own, brand }, noWindow).length > 0
      : filterStores([roll], dq, { ...DEFAULT_STORE_FILTERS, ...own, shift, hours }, noWindow).length > 0
  }

  return stores.filter((s) => {
    if (!matchesFacet(s.area, filters.region)) return false
    if (client.showGroupFacet && !matchesFacet(s.storeRegion, filters.group)) return false
    if (rollFiltered && rollup?.ok && !(s.roll && passesRoll(s.roll, rollup.dq))) return false
    if (needle) {
      const hay = [
        s.name,
        s.city,
        s.code,
        s.savedSaName,
        // The Planet Sports Dashboard's search also matches the area name (`filterPsStores`).
        ...(client.hasBrandFacet ? [s.roll?.brand, s.roll?.region, s.area] : []),
        ...storeSaNames(s, ctx.saNames),
      ]
      if (!hay.some((v) => v?.toLowerCase().includes(needle))) return false
    }
    return true
  })
}

// ---------------------------------------------------------------------------
// Groups (the SA list)
// ---------------------------------------------------------------------------

export type SaGroupKind = 'sa' | 'label' | 'unassigned' | 'needs_review' | 'not_in_territories'

export interface SaGroupTotals {
  stores: number
  /** Null (with every figure below) while the roll-up is missing or lacks one of the group's stores. Never 0 for "unknown". */
  dayPosts: number | null
  nightPosts: number | null
  /** Per day: scheduled window hours or authorized hours, by `client.manHoursBasis`. */
  manHours: number | null
  relievers: number | null
  /** Unfilled posts (roster): empty guard slots. */
  unfilled: number | null
  dqCount: number | null
}

export interface SaGroup {
  /** Employee id, `label:<text>`, 'unassigned', 'needs_review' or 'not_in_territories'. */
  key: string
  kind: SaGroupKind
  employeeId: string | null
  name: string
  /** Sorted by name; one entry per detachment id. */
  stores: TerritoryListStore[]
  totals: SaGroupTotals
  /** Store count per area as stored; `NO_REGION_KEY` for none. */
  byRegion: Record<string, number>
  /** Over the group's stores with a km; null when none has one. */
  avgKm: number | null
  maxKm: number | null
  /** Stores without a map location (they stay in their SA's group). */
  unmappedCount: number
}

const KIND_RANK: Record<SaGroupKind, number> = { sa: 0, label: 1, unassigned: 2, needs_review: 3, not_in_territories: 4 }

const round2 = (n: number) => Math.round(n * 100) / 100

const byStoreName = (a: TerritoryListStore, b: TerritoryListStore) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)

function groupName(s: TerritoryListStore, saNames: ReadonlyMap<string, string>): string {
  switch (s.assignee.kind) {
    case 'sa':
      return saNames.get(s.assignee.employeeId) ?? 'Unknown SA'
    case 'label':
      return s.assignee.label
    case 'unassigned':
      return 'Unassigned'
    case 'needs_review':
      return 'Needs review'
    case 'not_in_territories':
      return 'Not in territories'
  }
}

function groupTotals(stores: readonly TerritoryListStore[], ctx: ListContext): SaGroupTotals {
  const { rollup, client } = ctx
  const rolls = stores.flatMap((s) => (s.roll ? [s.roll] : []))
  // A sum that leaves one of the group's stores out is not the group's figure.
  if (!rollup?.ok || rolls.length < stores.length) {
    return { stores: stores.length, dayPosts: null, nightPosts: null, manHours: null, relievers: null, unfilled: null, dqCount: null }
  }
  const ids = new Set(stores.map((s) => s.id))
  const t = { dayPosts: 0, nightPosts: 0, manHours: 0, relievers: 0, unfilled: 0 }
  for (const r of rolls) {
    t.dayPosts += rollup.shiftCounts[r.id]?.day ?? 0
    t.nightPosts += rollup.shiftCounts[r.id]?.night ?? 0
    // Scheduled = duty-window hours, as buildSaWorkload sums them; authorized = the IDOF ledger, as Planet Sports shows.
    t.manHours += client.manHoursBasis === 'scheduled' ? (r.dayHours ?? 0) + (r.nightHours ?? 0) : r.authManHoursDay + r.authManHoursNight
    t.relievers += r.netRelieverTotal
    t.unfilled += r.vacancies
  }
  return {
    stores: stores.length,
    ...t,
    manHours: round2(t.manHours),
    relievers: round2(t.relievers),
    dqCount: rollup.dq.filter((d) => ids.has(d.detId)).length,
  }
}

/**
 * One group per SA / TBD label, then Unassigned, Needs review and Not in territories (only those with a store).
 * Pass the list built from `overlayProposal(...).stores` to group a proposal. Default order: by kind, then name.
 */
export function groupBySa(stores: readonly TerritoryListStore[], ctx: ListContext): SaGroup[] {
  const members = new Map<string, Map<string, TerritoryListStore>>()
  for (const s of stores) {
    const key = listStoreKey(s)
    const list = members.get(key) ?? new Map<string, TerritoryListStore>()
    list.set(s.id, s)
    members.set(key, list)
  }

  const groups: SaGroup[] = [...members].map(([key, list]) => {
    const own = [...list.values()].sort(byStoreName)
    const first = own[0]
    const kms = own.flatMap((s) => (s.km === null ? [] : [s.km]))
    const byRegion: Record<string, number> = {}
    for (const s of own) {
      const region = normalizeFacetValue(s.area) ?? NO_REGION_KEY
      byRegion[region] = (byRegion[region] ?? 0) + 1
    }
    return {
      key,
      kind: first.assignee.kind,
      employeeId: first.assignee.kind === 'sa' ? first.assignee.employeeId : null,
      name: groupName(first, ctx.saNames),
      stores: own,
      totals: groupTotals(own, ctx),
      byRegion,
      avgKm: kms.length > 0 ? kms.reduce((a, b) => a + b, 0) / kms.length : null,
      maxKm: kms.length > 0 ? Math.max(...kms) : null,
      unmappedCount: own.filter((s) => !s.hasLocation).length,
    }
  })

  return groups.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || byGroupName(a, b))
}

const byGroupName = (a: SaGroup, b: SaGroup) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key)

export type SaGroupSort = 'stores' | 'max' | 'avg' | 'manhours' | 'unfilled' | 'name'

const SORT_VALUE: Record<Exclude<SaGroupSort, 'name'>, (g: SaGroup) => number | null> = {
  stores: (g) => g.totals.stores,
  max: (g) => g.maxKm,
  avg: (g) => g.avgKm,
  manhours: (g) => g.totals.manHours,
  unfilled: (g) => g.totals.unfilled,
}

/**
 * SAs and TBD labels by the chosen figure, largest first, unknown last, ties by name then key ('name' is A to Z).
 * Unassigned, Needs review and Not in territories stay at the end, in that order.
 */
export function sortGroups(groups: readonly SaGroup[], sort: SaGroupSort): SaGroup[] {
  const value = sort === 'name' ? null : SORT_VALUE[sort]
  const bucket = (g: SaGroup) => (g.kind === 'sa' || g.kind === 'label' ? 0 : KIND_RANK[g.kind])
  return [...groups].sort((a, b) => {
    const rank = bucket(a) - bucket(b)
    if (rank !== 0) return rank
    if (value) {
      const av = value(a)
      const bv = value(b)
      if (av !== bv) {
        if (av === null) return 1
        if (bv === null) return -1
        return bv - av
      }
    }
    return byGroupName(a, b)
  })
}

// ---------------------------------------------------------------------------
// Nearest stores (the reassign card)
// ---------------------------------------------------------------------------

export interface NearestStore {
  id: string
  name: string
  km: number
  assignee: ListAssignee
}

/** The `n` closest other stores with a location. Empty when the store itself has none. */
export function nearestStores(storeId: string, stores: readonly TerritoryListStore[], n = 3): NearestStore[] {
  const from = stores.find((s) => s.id === storeId)?.location
  if (!from) return []
  return stores
    .flatMap((s) => (s.id === storeId || !s.location ? [] : [{ id: s.id, name: s.name, km: haversineKm(from, s.location), assignee: s.assignee }]))
    .sort((a, b) => a.km - b.km || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .slice(0, n)
}
