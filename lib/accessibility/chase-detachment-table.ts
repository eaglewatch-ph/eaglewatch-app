// Pure search / sort / paging of the Accessibility "By detachment" table (ChaseByDetachmentView), unit-tested without React. The input is the
// server's rank-ordered ChaseDetachmentRow list; an unsorted table keeps that order, and ties always keep it (the sort is stable).
// The state lives in four client-only URL params (the server never reads them): ?dq= ?dsort= ?dpage= ?dper=. Defaults are omitted.

import type { ChaseDetachmentRow } from './chase'
import type { SaGroupInfo, SortNode } from '@/lib/doc201/sa-grouping'

export const DETACHMENT_PARAMS = { q: 'dq', sort: 'dsort', page: 'dpage', per: 'dper' } as const

export const DETACHMENT_PER_PAGE_OPTIONS = [10, 15, 25, 50, 100]
export const DEFAULT_DETACHMENT_PER_PAGE = 15

export type DetachmentSortKey = 'name' | 'batch' | 'noAccount' | 'never' | 'expired' | 'total'
export type DetachmentSort = { key: DetachmentSortKey; dir: 'asc' | 'desc' } | null

const SORT_KEYS: readonly DetachmentSortKey[] = ['name', 'batch', 'noAccount', 'never', 'expired', 'total']
/** Text columns open A-Z; the count columns open biggest-first (the table's own rank is total desc). */
const FIRST_DIR: Record<DetachmentSortKey, 'asc' | 'desc'> = {
  name: 'asc', batch: 'asc', noAccount: 'desc', never: 'desc', expired: 'desc', total: 'desc',
}

/** ?dsort= ("key:asc" | "key:desc") -> sort; anything else (absent, unknown key, bad direction) = unsorted. */
export function parseDetachmentSort(raw: string | null | undefined): DetachmentSort {
  if (!raw) return null
  const [key, dir] = raw.split(':')
  if (!SORT_KEYS.includes(key as DetachmentSortKey)) return null
  if (dir !== 'asc' && dir !== 'desc') return null
  return { key: key as DetachmentSortKey, dir }
}

export function formatDetachmentSort(sort: DetachmentSort): string {
  return sort ? `${sort.key}:${sort.dir}` : ''
}

/** A header click: a new column opens in its natural direction, a second click flips it, a third returns to the rank order. */
export function nextDetachmentSort(current: DetachmentSort, key: DetachmentSortKey): DetachmentSort {
  if (!current || current.key !== key) return { key, dir: FIRST_DIR[key] }
  if (current.dir === FIRST_DIR[key]) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return null
}

/** ?dper= -> page size; anything not in the choices is the default. */
export function parseDetachmentPerPage(raw: string | null | undefined): number {
  const n = Number(raw)
  return DETACHMENT_PER_PAGE_OPTIONS.includes(n) ? n : DEFAULT_DETACHMENT_PER_PAGE
}

/** ?dpage= -> 1-based page; absent / not a positive whole number = 1. */
export function parseDetachmentPage(raw: string | null | undefined): number {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 1
}

/** Rows whose detachment name contains the query (case-insensitive) or whose batch number IS the query. Blank query = every row.
 *  Batch is an exact match on purpose: "2" must find batch 2, not batches 12 and 20. "No detachment" is found by its label. */
export function filterDetachmentRows(rows: ChaseDetachmentRow[], query: string): ChaseDetachmentRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return rows
  return rows.filter((r) =>
    r.detachmentName.toLowerCase().includes(q) || (r.batchNumber != null && String(r.batchNumber).trim().toLowerCase() === q))
}

const asNumber = (v: string | number): number | null => {
  const n = typeof v === 'number' ? v : Number(String(v).trim())
  return String(v).trim() !== '' && Number.isFinite(n) ? n : null
}

/** Batch order: numeric when both are numbers (2 before 10), else natural text order. */
function compareBatch(a: string | number, b: string | number): number {
  const na = asNumber(a)
  const nb = asNumber(b)
  if (na !== null && nb !== null) return na - nb
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
}

/** Sorted copy; null sort returns the input untouched (rank order). A detachment with no batch sorts last in BOTH directions. */
export function sortDetachmentRows(rows: ChaseDetachmentRow[], sort: DetachmentSort): ChaseDetachmentRow[] {
  if (!sort) return rows
  return [...rows].sort(rowComparator(sort))
}

function rowComparator(sort: NonNullable<DetachmentSort>): (a: ChaseDetachmentRow, b: ChaseDetachmentRow) => number {
  const mul = sort.dir === 'asc' ? 1 : -1
  return (a, b) => {
    switch (sort.key) {
      case 'name':
        return a.detachmentName.localeCompare(b.detachmentName, undefined, { sensitivity: 'base' }) * mul
      case 'batch': {
        if (a.batchNumber == null && b.batchNumber == null) return 0
        if (a.batchNumber == null) return 1
        if (b.batchNumber == null) return -1
        return compareBatch(a.batchNumber, b.batchNumber) * mul
      }
      default:
        return (a[sort.key] - b[sort.key]) * mul
    }
  }
}

/** The one row of an SA group: its (already searched) stores' counts summed. Its key is the group key, so it can never clash with a store id. */
export function aggregateChaseRows(children: ChaseDetachmentRow[], info: SaGroupInfo): ChaseDetachmentRow {
  const sum = (pick: (r: ChaseDetachmentRow) => number) => children.reduce((n, r) => n + pick(r), 0)
  return {
    key: info.key, detachmentId: null, detachmentName: info.label, batchNumber: null,
    noAccount: sum((r) => r.noAccount), never: sum((r) => r.never), expired: sum((r) => r.expired), total: sum((r) => r.total),
  }
}

/** Comparator for sortEntries: a group sorts by its label / summed counts like any row, its stores by their own. No sort = biggest total first
 *  (the table's rank; ties keep the input order), so a group lands by its SUM rather than where its first store happened to be. */
export function compareChaseEntries(sort: DetachmentSort): (a: SortNode<ChaseDetachmentRow>, b: SortNode<ChaseDetachmentRow>) => number {
  if (!sort) return (a, b) => b.row.total - a.row.total
  const rows = rowComparator(sort)
  return (a, b) => rows(a.row, b.row)
}

export type DetachmentPage = {
  rows: ChaseDetachmentRow[]
  /** The page actually shown (a request past the end is clamped to the last page). */
  page: number
  pageCount: number
  total: number
}

export function pageDetachmentRows(rows: ChaseDetachmentRow[], page: number, perPage: number): DetachmentPage {
  const pageCount = Math.max(1, Math.ceil(rows.length / perPage))
  const p = Math.min(Math.max(1, page), pageCount)
  return { rows: rows.slice((p - 1) * perPage, p * perPage), page: p, pageCount, total: rows.length }
}

/** The ticked keys that are still in the (searched, sorted) table, in the table's own order: the order the download links carry. */
export function tickedKeysInOrder(visible: ChaseDetachmentRow[], ticked: ReadonlySet<string>): string[] {
  return visible.filter((r) => ticked.has(r.key)).map((r) => r.key)
}

/** "Tick all": every row matching the search, on every page. */
export function tickAllKeys(matching: ChaseDetachmentRow[]): Set<string> {
  return new Set(matching.map((r) => r.key))
}
