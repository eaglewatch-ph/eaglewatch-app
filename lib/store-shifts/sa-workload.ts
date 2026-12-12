// lib/store-shifts/sa-workload.ts
//
// Pure per-SA workload aggregation for the Dashboard's SA workload table.
// No React — the client renders the table, this module just does the
// counting and sorting.

import type { StoreRollup, DqItem } from './manpower-rollup'

export interface SaWorkload {
  /** null = the unassigned bucket */
  sa: string | null
  /** employee_id for a profile link, when known. Bucketed by NAME (the
   *  identity the filter uses), so this is the first non-null id seen among
   *  the refs sharing that name — a store whose SA resolved only via the
   *  sa_name_raw fallback (employeeId: null) must not erase an id another
   *  store already supplied for the same person. */
  employeeId: string | null
  stores: number
  vacancies: number
  dqCount: number
  /** Store-shifts (day) — the snapshot's `total_posts` unit. */
  dayShifts: number
  /** Store-shifts (night). */
  nightShifts: number
  /** Σ scheduled window hours (dayHours + nightHours). */
  schedManHours: number
  /** Σ authorized man-hours (authManHoursDay + authManHoursNight), 2dp. */
  authManHours: number
  /** Σ netRelieverTotal, 2dp. */
  relievers: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

export type StoreShiftCounts = Record<string, { day: number; night: number }>

/** Store-shifts per store, from the rollup's shift rows (server-side; plain
 *  data so it can cross to the client). */
export function buildStoreShiftCounts(rows: Array<{ detachmentId: string; shift: 'day' | 'night' }>): StoreShiftCounts {
  const out: StoreShiftCounts = {}
  for (const r of rows) {
    const c = (out[r.detachmentId] ??= { day: 0, night: 0 })
    c[r.shift] += 1
  }
  return out
}

/**
 * Per-SA workload: store count, vacancy sum, DQ-item count, store-shifts,
 * scheduled/authorized man-hours and relievers.
 *
 * A store carrying TWO SAs (a day SA + a night SA) counts toward BOTH of
 * their buckets — this matches how the SA filter (`store-filters.ts`)
 * already treats `saRefs` as per-person membership, not a single owner. As
 * a result Σ chip.stores can exceed `stores.length`; that is correct, not a
 * bug — it reflects real double-coverage, not double-counting an error.
 *
 * Sort: most stores first, then name A→Z; the unassigned bucket always
 * sorts last regardless of its size, and is omitted entirely when every
 * store has at least one SA.
 */
export function buildSaWorkload(stores: StoreRollup[], dq: DqItem[], shiftCounts: StoreShiftCounts = {}): SaWorkload[] {
  const dqCountByStore = new Map<string, number>()
  for (const d of dq) {
    dqCountByStore.set(d.detId, (dqCountByStore.get(d.detId) ?? 0) + 1)
  }

  type Bucket = Omit<SaWorkload, 'sa'>
  const buckets = new Map<string | null, Bucket>()
  const bump = (key: string | null, employeeId: string | null, s: StoreRollup) => {
    if (!buckets.has(key)) buckets.set(key, { employeeId: null, stores: 0, vacancies: 0, dqCount: 0, dayShifts: 0, nightShifts: 0, schedManHours: 0, authManHours: 0, relievers: 0 })
    const b = buckets.get(key)!
    if (b.employeeId == null && employeeId != null) b.employeeId = employeeId
    b.stores += 1
    b.vacancies += s.vacancies
    b.dqCount += dqCountByStore.get(s.id) ?? 0
    b.dayShifts += shiftCounts[s.id]?.day ?? 0
    b.nightShifts += shiftCounts[s.id]?.night ?? 0
    b.schedManHours += (s.dayHours ?? 0) + (s.nightHours ?? 0)
    b.authManHours += s.authManHoursDay + s.authManHoursNight
    b.relievers += s.netRelieverTotal
  }

  for (const s of stores) {
    if (s.saRefs.length === 0) { bump(null, null, s); continue }
    for (const ref of s.saRefs) bump(ref.name, ref.employeeId, s)
  }

  const out: SaWorkload[] = [...buckets.entries()].map(([sa, v]) => ({
    sa,
    ...v,
    authManHours: round2(v.authManHours),
    relievers: round2(v.relievers),
  }))
  out.sort((a, b) => {
    if (a.sa === null) return 1
    if (b.sa === null) return -1
    if (b.stores !== a.stores) return b.stores - a.stores
    return a.sa.localeCompare(b.sa)
  })
  return out
}

export type SaWorkloadSortKey =
  | 'sa' | 'stores' | 'dayShifts' | 'nightShifts' | 'schedManHours' | 'authManHours' | 'relievers' | 'vacancies' | 'dqCount'

/** Column sort for the workload table. The unassigned bucket always sorts
 *  last (it is not a person); ties break on name A→Z. */
export function sortSaWorkload(rows: SaWorkload[], key: SaWorkloadSortKey, dir: 1 | -1): SaWorkload[] {
  return [...rows].sort((a, b) => {
    if (a.sa === null) return 1
    if (b.sa === null) return -1
    const c = key === 'sa' ? a.sa.localeCompare(b.sa) : a[key] - b[key]
    return c !== 0 ? c * dir : a.sa.localeCompare(b.sa)
  })
}

/** Everything the per-SA drill drawer needs for one SA (or the unassigned
 *  bucket when `sa === null`), derived from the same `stores`/`dq` the chips
 *  row and the store list already render off — no separate data source, so
 *  the drawer can never disagree with the chip that opened it. */
export interface SaDrillDown {
  /** null = the unassigned bucket ("No SA assigned") */
  sa: string | null
  /** First non-null employeeId among this SA's stores — mirrors
   *  SaWorkload.employeeId's "first ref that has one" rule. Always null for
   *  the unassigned bucket (nothing to link a profile to). */
  employeeId: string | null
  /** This SA's stores, sorted vacancies-first then name A→Z. */
  stores: StoreRollup[]
  /** DQ items belonging to those stores (by detId membership). */
  dq: DqItem[]
  /** Σ per-store `vacancies` across `stores` — same formula as
   *  buildSaWorkload's per-bucket sum. */
  vacancies: number
}

/**
 * Pure helper backing the per-SA drill drawer. `sa === null` selects stores
 * with an empty `saRefs` (the unassigned bucket) — same identity the SA
 * filter and buildSaWorkload use elsewhere, so "click the unassigned chip"
 * and "open its drawer" can never show different stores.
 */
export function buildSaDrillDown(sa: string | null, stores: StoreRollup[], dq: DqItem[]): SaDrillDown {
  const matched = sa === null
    ? stores.filter((s) => s.saRefs.length === 0)
    : stores.filter((s) => s.saRefs.some((r) => r.name === sa))

  let employeeId: string | null = null
  if (sa !== null) {
    for (const s of matched) {
      const ref = s.saRefs.find((r) => r.name === sa)
      if (ref?.employeeId != null) { employeeId = ref.employeeId; break }
    }
  }

  const matchedIds = new Set(matched.map((s) => s.id))
  const matchedDq = dq.filter((d) => matchedIds.has(d.detId))

  const vacancies = matched.reduce((sum, s) => sum + s.vacancies, 0)

  const sortedStores = [...matched].sort((a, b) => {
    const aVac = a.slotsTotal > 0 && a.slotsFilled < a.slotsTotal ? 0 : 1
    const bVac = b.slotsTotal > 0 && b.slotsFilled < b.slotsTotal ? 0 : 1
    if (aVac !== bVac) return aVac - bVac
    return a.name.localeCompare(b.name)
  })

  return { sa, employeeId, stores: sortedStores, dq: matchedDq, vacancies }
}
