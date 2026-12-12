// app/dashboard/admin/deployment/expiring-files/overview/renewed-sort.ts
//
// Pure sort / page-size helpers for the "Renewed guards" table. No server or
// client imports, so the 'use server' action files, the loader and the client
// table all share ONE allowlist and ONE comparator.
//
// Two server paths (see loadRenewedPage):
//  - DB keys (renewed / old_expiry / new_expiry) are columns of the events
//    table itself, so PostgREST orders them and `.range()` slices the page.
//  - Embed keys (guard / detachment / document) live on a parent/embedded row;
//    PostgREST cannot order parent rows by an embedded column (see the note at
//    the top of expiring-files/records-query.ts), so the loader reads the whole
//    window, sorts here with `compareRenewed`, and slices with `sortAndSlice`.

import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { doc201FilterViewOption, parseDoc201FilterView, type Doc201FilterView } from '@/lib/doc201/doc-filter-views'
import { parseSort, type SortDir } from '@/lib/queue-page/sort'

export const RENEWED_SORT_KEYS = ['guard', 'detachment', 'document', 'copy', 'old_expiry', 'new_expiry', 'renewed'] as const
export type RenewedSortKey = (typeof RENEWED_SORT_KEYS)[number]
export type RenewedSort = { key: RenewedSortKey; dir: SortDir }

/** Today's order: newest renewal first. Omitted from the URL. */
export const DEFAULT_RENEWED_SORT: RenewedSort = { key: 'renewed', dir: 'desc' }

/** Keys PostgREST can order on the events table itself (the fast, `.range()` path). */
export const RENEWED_DB_SORT_KEYS: readonly RenewedSortKey[] = ['renewed', 'old_expiry', 'new_expiry']
export const isDbSortKey = (k: RenewedSortKey): boolean => RENEWED_DB_SORT_KEYS.includes(k)

/** Events-table column behind each DB sort key. */
export const RENEWED_DB_COLUMN: Record<'renewed' | 'old_expiry' | 'new_expiry', string> = {
  renewed: 'created_at',
  old_expiry: 'old_expiry',
  new_expiry: 'new_expiry',
}

/** Text columns start A→Z; date columns start newest/latest first; copy starts worst first (see renewedCopyRank). */
export function defaultDirFor(key: RenewedSortKey): SortDir {
  return key === 'guard' || key === 'detachment' || key === 'document' || key === 'copy' ? 'asc' : 'desc'
}

// ---------------------------------------------------------------------------------------------------- hard / soft copy

/** The Copy chips (?rcopy=): URL value -> chip label. null = All. They mirror doc201_copy_filter_match for the document's CURRENT lane. */
export const RENEWED_COPY_FILTERS = ['hard_missing', 'soft_missing', 'promise_overdue'] as const
export type RenewedCopyFilter = (typeof RENEWED_COPY_FILTERS)[number]
export const RENEWED_COPY_FILTER_LABELS: Record<RenewedCopyFilter, string> = {
  hard_missing: 'No hard copy',
  soft_missing: 'No current scan',
  promise_overdue: 'Past due date',
}
/** The empty-state clause for an active chip ("No renewals <clause> in the last 14 days"); the chip label itself does not read after "with". */
export const RENEWED_COPY_EMPTY_CLAUSES: Record<RenewedCopyFilter, string> = {
  hard_missing: 'with no hard copy',
  soft_missing: 'with no current scan',
  promise_overdue: 'with a past due date',
}

/** Untrusted ?rcopy= / action arg -> an allowlisted filter; anything else is null (all). */
export function parseRenewedCopy(raw: unknown): RenewedCopyFilter | null {
  return typeof raw === 'string' && (RENEWED_COPY_FILTERS as readonly string[]).includes(raw) ? (raw as RenewedCopyFilter) : null
}

/** The slice of a doc201_copy_status row the filter and the sort read (CopyStatusRow satisfies it). */
export type RenewedCopyFields = {
  soft_state: string
  hard_receipt_id: number | null
  possession: string
  deadline: string
}

/**
 * THE "has a hard copy" test, shared by the No hard copy chip, the sort rank and the Copy cell text so they cannot disagree. In SQL
 * (20261109150100_doc201_copy_writers.sql) possession = 'with_hr' is set exactly when has_receipt, which is exactly when hard_receipt_id is
 * non-null, so the two halves agree today; reading both keeps a future drift from showing a received cell that the chip still lists.
 */
export function hasHardCopy(row: Pick<RenewedCopyFields, 'hard_receipt_id' | 'possession'>): boolean {
  return row.hard_receipt_id != null || row.possession === 'with_hr'
}

/** Same predicates as doc201_copy_filter_match (20261109150100), for a current-lane row. */
export function renewedCopyMatches(row: RenewedCopyFields, filter: RenewedCopyFilter): boolean {
  switch (filter) {
    case 'hard_missing': return !hasHardCopy(row)
    case 'soft_missing': return row.soft_state !== 'current'
    case 'promise_overdue': return row.deadline === 'overdue'
  }
}

/** Sort rank of a copy state, lower = needs more attention: hard (overdue, missing, with someone / promised, received) x 10 + soft. */
export function renewedCopyRank(row: RenewedCopyFields): number {
  const hard = row.deadline === 'overdue' ? 0
    : hasHardCopy(row) ? 3
    : row.possession === 'with_supervisor' || row.deadline === 'due' ? 2 : 1
  const soft = row.soft_state === 'none' ? 0 : row.soft_state === 'current' ? 3 : row.soft_state === 'pending' ? 2 : 1
  return hard * 10 + soft
}

/** Untrusted `key:dir` (URL param or action arg) → an allowlisted sort; anything else is the default. */
export function parseRenewedSort(raw: string | null | undefined): RenewedSort {
  const s = parseSort(raw)
  if (!s || !(RENEWED_SORT_KEYS as readonly string[]).includes(s.key)) return DEFAULT_RENEWED_SORT
  return { key: s.key as RenewedSortKey, dir: s.dir }
}

export const formatRenewedSort = (s: RenewedSort): string => `${s.key}:${s.dir}`

export const isDefaultRenewedSort = (s: RenewedSort): boolean =>
  s.key === DEFAULT_RENEWED_SORT.key && s.dir === DEFAULT_RENEWED_SORT.dir

/** Header click: the active column flips direction, a new column starts at its natural direction. */
export function nextRenewedSort(current: RenewedSort, key: RenewedSortKey): RenewedSort {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: defaultDirFor(key) }
}

export const RENEWED_PER_PAGE_OPTIONS = [10, 25, 50, 100]
export const DEFAULT_RENEWED_PER_PAGE = 10

/** Untrusted page size (number or numeric string) → one of the offered sizes; anything else is the default (10). */
export function parseRenewedPerPage(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw) : raw
  return typeof n === 'number' && RENEWED_PER_PAGE_OPTIONS.includes(n) ? n : DEFAULT_RENEWED_PER_PAGE
}

/** Last page for `total` rows (always ≥ 1). */
export const renewedLastPage = (total: number, perPage: number): number =>
  Math.max(1, Math.ceil(total / perPage))

/** Page beyond the end (deep link + a bigger page size) → the last page; junk → 1. */
export function clampRenewedPage(page: number, total: number, perPage: number): number {
  const p = Number.isInteger(page) && page >= 1 ? page : 1
  return Math.min(p, renewedLastPage(total, perPage))
}

/** The Document column / export label; the same wording the import preview uses for a type it cannot name. */
export const UNKNOWN_DOC_LABEL = 'Unknown document'
export const renewedDocLabel = (docKey: Doc201GridKey | null): string => (docKey ? DOC201_GRID_SHORT_LABELS[docKey] : UNKNOWN_DOC_LABEL)

/** What the comparator needs from a row (RenewedPageRow plus the raw timestamp for the tiebreak). */
export interface RenewedSortable {
  id: string
  guardName: string
  detachmentName: string | null
  /** null = a document type the loader could not map to a grid key (shown as "Unknown document", never as another document). */
  docKey: Doc201GridKey | null
  oldExpiry: string | null
  newExpiry: string | null
  /** created_at (ISO) — same-instant bulk imports are common, so it is also the tiebreak. */
  createdAt: string
  /** renewedCopyRank of the document's copy state; null/absent = no projection row (sorts last in both directions). */
  copyRank?: number | null
}

/** A number-valued twin of cmpIso for the copy rank. */
function cmpNum(a: number | null | undefined, b: number | null | undefined, dir: SortDir): number {
  if (a == null && b == null) return 0
  if (a == null) return 1
  if (b == null) return -1
  const c = a < b ? -1 : a > b ? 1 : 0
  return dir === 'asc' ? c : -c
}

const collator = new Intl.Collator('en-PH', { sensitivity: 'accent' }) // case-insensitive, still tells Ñ from N

function cmpText(a: string | null, b: string | null, dir: SortDir): number {
  if (a == null && b == null) return 0
  if (a == null) return 1 // nulls last in BOTH directions
  if (b == null) return -1
  const c = collator.compare(a, b)
  return dir === 'asc' ? c : -c
}

function cmpIso(a: string | null, b: string | null, dir: SortDir): number {
  if (a == null && b == null) return 0
  if (a == null) return 1
  if (b == null) return -1
  const c = a < b ? -1 : a > b ? 1 : 0 // ISO / date-only strings sort lexicographically
  return dir === 'asc' ? c : -c
}

/** Total order for a sort: the chosen key (nulls last), then created_at desc, then id asc. */
export function compareRenewed(sort: RenewedSort): (a: RenewedSortable, b: RenewedSortable) => number {
  return (a, b) => {
    let c = 0
    switch (sort.key) {
      case 'guard': c = cmpText(a.guardName, b.guardName, sort.dir); break
      case 'detachment': c = cmpText(a.detachmentName, b.detachmentName, sort.dir); break
      case 'document': c = cmpText(renewedDocLabel(a.docKey), renewedDocLabel(b.docKey), sort.dir); break
      case 'copy': c = cmpNum(a.copyRank, b.copyRank, sort.dir); break
      case 'old_expiry': c = cmpIso(a.oldExpiry, b.oldExpiry, sort.dir); break
      case 'new_expiry': c = cmpIso(a.newExpiry, b.newExpiry, sort.dir); break
      case 'renewed': c = cmpIso(a.createdAt, b.createdAt, sort.dir); break
    }
    if (c !== 0) return c
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  }
}

/** Sorts a whole window, then returns the requested page (clamped to the last page) and the exact total. */
export function sortAndSlice<T extends RenewedSortable>(
  items: readonly T[],
  sort: RenewedSort,
  page: number,
  perPage: number,
): { rows: T[]; total: number; page: number } {
  const sorted = [...items].sort(compareRenewed(sort))
  const total = sorted.length
  const p = clampRenewedPage(page, total, perPage)
  return { rows: sorted.slice((p - 1) * perPage, p * perPage), total, page: p }
}

// ---------------------------------------------------------------------------------------------------- document chips

/** Untrusted ?rdoc= / action arg -> a document chip; anything else (absent, unknown, a non-string) is 'all'. */
export function parseRenewedDocView(raw: unknown): Doc201FilterView {
  return parseDoc201FilterView(typeof raw === 'string' ? raw : undefined)
}

/**
 * The `document_type_id`s a document chip selects, from the EVENT type map (id -> grid key; getDoc201EventTypeMap). null = "All docs"
 * (no narrowing). A handful of ids (LESC is the Security License type, the clearances are three, Clinic docs two), so `.in()` is safe.
 * An empty array means the chip's documents have no type row at all: the caller returns an empty list rather than an unfiltered one.
 */
export function renewedDocTypeIds(view: Doc201FilterView, typeMap: ReadonlyMap<string, Doc201GridKey>): string[] | null {
  const keys = doc201FilterViewOption(view).keys
  if (!keys) return null
  return [...typeMap].filter(([, key]) => keys.includes(key)).map(([id]) => id)
}
