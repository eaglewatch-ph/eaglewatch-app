// lib/timesheet/filters.ts
//
// The list of the timesheet page as the browser holds it: its types, the address, and the filters applied on the page. Safe on the client:
// nothing here imports a loader or store-state (types only).
import type { StoreCounts, StoreStatus } from './store-state'
import type { RequestKind, Shift, StoreRow } from './types'

/** One store's half month in the list. No days in it. */
export type StoreSummary = {
  status: StoreStatus
  counts: StoreCounts
  /** The guards behind counts.silentGuards, so that a guard at two stores is counted once. */
  silentIds: string[]
  counted: number
  /** null: a shift has no order on file. */
  ordered: number | null
  guards: string[]
  checkedBy: string | null
  checkedAt: string | null
  copiedBy: string | null
  copiedAt: string | null
  print: string
}

export type ListStore = {
  id: string
  name: string
  area: string | null
  /** The group's number, as text: the address and the filter compare it as text. */
  storeGroup: string | null
  storeGroupLabel: string | null
  type: StoreRow['type']
  compare: boolean
  /** The other SAs of a store that has more than one. */
  also: string[]
  /** A covered store only. */
  coverDates: string[] | null
  /** null for a covered store: no status, no counts. */
  summary: StoreSummary | null
}

/** `mine` is an SA's own list, `covered` the stores they only cover. */
export type SaGroupRow = { key: string; kind: 'sa' | 'unassigned' | 'mine' | 'covered'; name: string; stores: ListStore[] }

export type WaitingItem = {
  key: string
  storeId: string
  storeName: string
  /** null: a saved day that waits, with no request on file. */
  what: RequestKind | 'own_line' | null
  guardName: string | null
  date: string | null
  shift: Shift | null
  /** `other`: the viewer's own hours. */
  by: 'head_sa' | 'office' | 'other'
  held: boolean
}

/** Head SA and head office see every SA's stores and filter by SA. */
export type Viewer = { seesAll: boolean }

export const AREAS = ['Luzon', 'NCR'] as const
export const STORE_TYPES = ['company', 'franchise', 'roving'] as const
export const TYPE_LABELS: Record<StoreRow['type'], string> = { company: 'Company', franchise: 'Franchise', roving: 'Roving' }
export const STATUS_FILTERS = ['to_settle', 'look_again', 'ready', 'checked'] as const
export type StatusFilter = (typeof STATUS_FILTERS)[number]
export const STATUS_LABELS: Record<StoreStatus, string> = {
  to_settle: 'To settle', look_again: 'Look again', ready: 'Ready to check', checked: 'Checked', up_to_date: 'Up to date',
}
export const UNASSIGNED = 'unassigned'

export type Filters = {
  /** null: the address names no half month. */
  half: string | null
  /** An employee id, `unassigned`, or null for all SAs. Kept as typed, so that an unknown one is flagged and never read as all. */
  sa: string | null
  area: (typeof AREAS)[number] | null
  type: StoreRow['type'] | null
  group: string | null
  hand: boolean
  status: StatusFilter | null
  q: string
  view: 'store' | 'day'
  day: string | null
  store: string | null
}

export const isHalfStart = (value: string): boolean => /^\d{4}-(0[1-9]|1[0-2])-(01|16)$/.test(value)

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

const oneOf = <T extends string>(values: readonly T[], value: string): T | null => values.find((v) => v === value) ?? null

export function parseFilters(params: URLSearchParams | Record<string, string | string[] | undefined>, viewer: Viewer): Filters {
  const get = (key: string): string => {
    const value = typeof params.get === 'function' ? params.get(key) : (params as Record<string, string | string[] | undefined>)[key]
    return (Array.isArray(value) ? value[0] : value) ?? ''
  }
  const half = get('half')
  const day = get('day')
  return {
    half: isHalfStart(half) ? half : null,
    sa: viewer.seesAll ? get('sa') || null : null,
    area: oneOf(AREAS, get('area')),
    type: oneOf(STORE_TYPES, get('type')),
    group: get('group') || null,
    hand: get('hand') === '1',
    status: oneOf(STATUS_FILTERS, get('status')),
    q: get('q'),
    view: get('view') === 'day' ? 'day' : 'store',
    day: DATE.test(day) ? day : null,
    store: get('store') || null,
  }
}

export function filtersToParams(f: Filters): URLSearchParams {
  const params = new URLSearchParams()
  const entries: [string, string | null][] = [
    ['half', f.half], ['sa', f.sa], ['area', f.area], ['type', f.type], ['group', f.group], ['hand', f.hand ? '1' : null],
    ['status', f.status], ['q', f.q.trim() || null], ['view', f.view === 'day' ? 'day' : null], ['day', f.day], ['store', f.store],
  ]
  for (const [key, value] of entries) if (value) params.set(key, value)
  return params
}

/** Area, type and group: what the chip counts and the gap line follow, with the half month and the SA the server already applied. */
export const matchesBase = (store: ListStore, f: Filters): boolean =>
  (!f.area || store.area === f.area) && (!f.type || store.type === f.type) && (!f.group || store.storeGroup === f.group)

/** The store groups on the list, by number. */
export function groupOptions(stores: ListStore[]): { value: string; label: string }[] {
  const labels = new Map(stores.flatMap((s) => (s.storeGroup ? [[s.storeGroup, s.storeGroupLabel ?? s.storeGroup] as const] : [])))
  return [...labels].map(([value, label]) => ({ value, label })).sort((a, b) => Number(a.value) - Number(b.value))
}

export function matchesAll(store: ListStore, f: Filters): boolean {
  const q = f.q.trim().toLowerCase()
  return (
    matchesBase(store, f) &&
    (!q || [store.name, ...(store.summary?.guards ?? [])].some((text) => text.toLowerCase().includes(q))) &&
    (!f.hand || (store.summary?.counts.handDays ?? 0) > 0) &&
    (!f.status || store.summary?.status === f.status)
  )
}

const summaries = (stores: ListStore[]): StoreSummary[] => stores.flatMap((s) => (s.summary ? [s.summary] : []))
const withStatus = (rows: StoreSummary[], status: StoreStatus) => rows.filter((s) => s.status === status).length
const total = (rows: StoreSummary[], key: keyof StoreCounts) => rows.reduce((n, s) => n + s.counts[key], 0)

/** The counts on the status chips (stores) and on the gap line (days, days, guards). */
export function chipTotals(stores: ListStore[], f: Filters) {
  const rows = summaries(stores.filter((s) => matchesBase(s, f)))
  return {
    all: rows.length,
    to_settle: withStatus(rows, 'to_settle'),
    look_again: withStatus(rows, 'look_again'),
    ready: withStatus(rows, 'ready'),
    checked: withStatus(rows, 'checked'),
    missing: total(rows, 'missing'),
    decide: total(rows, 'decide'),
    silentGuards: new Set(rows.flatMap((s) => s.silentIds)).size,
  }
}

/** One SA's line. */
export function groupTotals(stores: ListStore[]) {
  const rows = summaries(stores)
  return {
    stores: rows.length,
    checked: withStatus(rows, 'checked'),
    ready: withStatus(rows, 'ready'),
    lookAgain: withStatus(rows, 'look_again'),
    toSettle: withStatus(rows, 'to_settle'),
    handDays: total(rows, 'handDays'),
    lastChecked: rows.map((s) => s.checkedAt).filter((at): at is string => !!at).sort().at(-1) ?? null,
  }
}
