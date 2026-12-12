// lib/doc201/expired-history.ts
// Pure shaper for the Overview "Expired documents — monthly history" section:
// rows from the doc201_expired_history RPC → a zero-filled doc-type × month
// matrix plus a Total series. No Supabase, no React — vitest-covered
// (due-by-month.ts sibling pattern).

import { DOC201_GRID_KEYS, type Doc201GridKey } from './expiry'
import { monthKeysFrom } from './due-by-month'
import { phtDateOf } from '@/lib/datetime/pht'

/** First month whose backlog figure is EXACT. The renewal event ledger
 *  (employee_document_events) starts 2026-07-20 — renewals made before it are
 *  invisible to the reconstruction, so months before this are floors
 *  (minimums that slightly undercount). Independent of freezing: a closed month
 *  is saved at month-end and never changes, but a frozen pre-Jul month is still
 *  a minimum. */
export const DOC201_HISTORY_EXACT_FROM_MONTH = '2026-07'

/** First month whose month-end list is saved (#2048). Earlier months were frozen as totals only; their guards' identities were not kept. */
export const DOC201_MONTH_LIST_FROM = '2026-11'

export interface ExpiredHistoryRpcRow {
  month: string // 'YYYY-MM'
  doc_key: string
  expired_count: number
}

export interface ExpiredHistoryRow {
  docKey: Doc201GridKey
  /** One entry per month key, zero-filled. */
  counts: number[]
}

/** Months whose figure has been saved at month-end (public.doc201_expired_history_months):
 *  'YYYY-MM' → the ISO instant it was frozen. A frozen month no longer changes. */
export type ExpiredHistoryFrozenMonths = Record<string, string>

/** Frozen months that carry a list marker (doc201_expired_history_months.detail_status): 'complete' = the saved list adds up to the saved totals,
 *  'unavailable' = it could not be saved (repairable). A frozen month absent here was frozen before the list existed. */
export type ExpiredHistoryDetailMonths = Record<string, 'complete' | 'unavailable'>

export interface ExpiredHistoryData {
  /** Consecutive 'YYYY-MM' keys, first tracked month → current month. */
  months: string[]
  /** One row per grid key in DOC201_GRID_KEYS order, always all 8 — an
   *  all-zero row reads as "no backlog", not gone. */
  rows: ExpiredHistoryRow[]
  /** Column sums across all 8 doc types. */
  totals: number[]
  /** Which of `months` are frozen, and when. Empty = none frozen (also the
   *  fallback when the freeze table can't be read — the table still renders). */
  frozenMonths: ExpiredHistoryFrozenMonths
  /** The list marker of each frozen month (see ExpiredHistoryDetailMonths). REQUIRED, so a caller that builds the data cannot silently drop it: every
   *  slice carries it through. {} = no month has a list (also the fallback when the months read fails: the table renders with no links). */
  detailMonths: ExpiredHistoryDetailMonths
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** "November 2026" from "2026-11" (a fixed table, not locale formatting: SSR and hydration cannot disagree). */
export function monthYearLabel(month: string): string {
  return `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
}

/** Header hover/aria text for a frozen month: "Frozen 3 Aug 2026 — this month
 *  no longer changes". The instant is read as a Manila calendar date and the
 *  month name comes from a fixed table, so SSR and hydration cannot disagree
 *  (lint:tz idiom — no runtime-zone formatting). */
export function frozenMonthTitle(frozenAtIso: string): string {
  const d = phtDateOf(frozenAtIso)
  const label = `${Number(d.slice(8, 10))} ${MONTH_ABBR[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`
  return `Frozen ${label} — this month no longer changes`
}

/** Whole months from `from`'s month through `to`'s month, inclusive.
 *  Date-string arithmetic on the 'YYYY-MM' prefixes — no Date construction,
 *  so no timezone exposure. Returns 0 when `from` is after `to`. */
export function monthSpanInclusive(from: string, to: string): number {
  const fy = Number(from.slice(0, 4))
  const fm = Number(from.slice(5, 7))
  const ty = Number(to.slice(0, 4))
  const tm = Number(to.slice(5, 7))
  return Math.max(0, (ty - fy) * 12 + (tm - fm) + 1)
}

const KNOWN_KEYS = new Set<string>(DOC201_GRID_KEYS)

export function shapeExpiredHistory(
  rpcRows: ExpiredHistoryRpcRow[],
  from: string,
  today: string,
  frozen: ExpiredHistoryFrozenMonths = {},
  detail: ExpiredHistoryDetailMonths = {},
): ExpiredHistoryData {
  const months = monthKeysFrom(from, monthSpanInclusive(from, today))
  const indexByMonth = new Map(months.map((m, i) => [m, i]))
  const countsByKey = new Map<Doc201GridKey, number[]>(
    DOC201_GRID_KEYS.map((k) => [k, months.map(() => 0)]),
  )

  for (const r of rpcRows) {
    if (!KNOWN_KEYS.has(r.doc_key)) continue
    const col = indexByMonth.get(r.month)
    if (col === undefined) continue // out-of-range month (defensive; RPC range matches)
    countsByKey.get(r.doc_key as Doc201GridKey)![col] += r.expired_count
  }

  const rows = DOC201_GRID_KEYS.map((docKey) => ({ docKey, counts: countsByKey.get(docKey)! }))
  const totals = months.map((_, i) => rows.reduce((n, row) => n + row.counts[i], 0))
  // Only months on the axis can carry a lock; stray keys are dropped.
  const frozenMonths: ExpiredHistoryFrozenMonths = {}
  for (const m of months) if (frozen[m]) frozenMonths[m] = frozen[m]
  const detailMonths: ExpiredHistoryDetailMonths = {}
  for (const m of months) if (frozen[m] && detail[m]) detailMonths[m] = detail[m]
  return { months, rows, totals, frozenMonths, detailMonths }
}

/**
 * Narrow an already-shaped series to a subset of doc types, re-summing Total.
 *
 * The clinic-only toggle on the history table needs NO new data — `data`
 * already carries every type's counts and the view only decides which ones to
 * sum (the same argument DueByMonthSection's `?cal=` toggle makes). Doing it
 * here, purely, is what lets the table, the sparkline, the Change row and the
 * CSV all follow the toggle from one source instead of four.
 *
 * ⚠️ The Total this returns is NOT comparable to a target set against the
 * all-documents total. Callers must hide the Target row when the view is
 * narrowed — `null` keys (= no narrowing) returns `data` untouched so the
 * unnarrowed path is byte-identical to what it was.
 */
export function sliceExpiredHistory(
  data: ExpiredHistoryData,
  keys: readonly Doc201GridKey[] | null | undefined,
): ExpiredHistoryData {
  if (!keys) return data
  const wanted = new Set(keys)
  const rows = data.rows.filter((r) => wanted.has(r.docKey))
  const totals = data.months.map((_, i) => rows.reduce((n, row) => n + row.counts[i], 0))
  return { months: data.months, rows, totals, frozenMonths: data.frozenMonths, detailMonths: data.detailMonths }
}

/**
 * Re-order the doc-type rows for display. Rows not named in `order` keep their
 * relative position after the named ones; Total/months are untouched. Kept out
 * of shapeExpiredHistory so the RPC shape (DOC201_GRID_KEYS order) stays what
 * every other consumer reads.
 */
export function orderExpiredHistoryRows(
  data: ExpiredHistoryData,
  order: readonly Doc201GridKey[],
): ExpiredHistoryData {
  const rank = (k: Doc201GridKey) => {
    const i = order.indexOf(k)
    return i === -1 ? order.length : i
  }
  const rows = data.rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r.docKey) - rank(b.r.docKey) || a.i - b.i)
    .map((x) => x.r)
  return { ...data, rows }
}

/** Distinct 'YYYY' keys present on the month axis, ascending. */
export function expiredHistoryYears(data: Pick<ExpiredHistoryData, 'months'>): string[] {
  return [...new Set(data.months.map((m) => m.slice(0, 4)))].sort()
}

/** The year shown when `?hy=` is absent or invalid: the year of `today`, or the
 *  latest year on the axis when today's year has no months. '' on an empty axis. */
export function defaultExpiredHistoryYear(
  data: Pick<ExpiredHistoryData, 'months'>,
  today: string,
): string {
  const years = expiredHistoryYears(data)
  const current = today.slice(0, 4)
  return years.includes(current) ? current : (years[years.length - 1] ?? '')
}

/** `?hy=` → a year that exists on the axis; anything else → the default. */
export function parseExpiredHistoryYear(
  raw: string | undefined,
  data: Pick<ExpiredHistoryData, 'months'>,
  today: string,
): string {
  return raw !== undefined && expiredHistoryYears(data).includes(raw)
    ? raw
    : defaultExpiredHistoryYear(data, today)
}

/** True when `?hy=` names a year on the axis, i.e. the user chose it (the KPI-sheet
 *  copy follows it). Absent, or a year not on the axis, is not a choice. */
export function isExplicitExpiredHistoryYear(
  raw: string | undefined,
  data: Pick<ExpiredHistoryData, 'months'> | null,
): boolean {
  return !!data && raw !== undefined && expiredHistoryYears(data).includes(raw)
}

export interface ExpiredHistoryYearSlice extends ExpiredHistoryData {
  /** Total of the month just before the first shown month in the FULL series
   *  (Dec of the prior year for a Jan start), or null when there is none —
   *  what the first Change cell compares against. */
  priorTotal: number | null
}

/**
 * Keep only one year's months. Total is re-read from the already-summed series
 * (so a narrowed doc view composes), frozen months are cut to the year, and
 * `priorTotal` carries the preceding month so the year's first Change cell is a
 * real delta rather than "—". A year with no months falls back to the latest
 * year on the axis; empty data comes back untouched with a null prior.
 */
export function sliceExpiredHistoryYear(
  data: ExpiredHistoryData,
  year: string,
): ExpiredHistoryYearSlice {
  const years = expiredHistoryYears(data)
  if (years.length === 0) return { ...data, priorTotal: null }
  const y = years.includes(year) ? year : years[years.length - 1]
  const idx: number[] = []
  data.months.forEach((m, i) => { if (m.startsWith(y)) idx.push(i) })
  const months = idx.map((i) => data.months[i])
  const frozenMonths: ExpiredHistoryFrozenMonths = {}
  for (const m of months) if (data.frozenMonths[m]) frozenMonths[m] = data.frozenMonths[m]
  const detailMonths: ExpiredHistoryDetailMonths = {}
  for (const m of months) if (data.detailMonths[m]) detailMonths[m] = data.detailMonths[m]
  return {
    months,
    rows: data.rows.map((r) => ({ docKey: r.docKey, counts: idx.map((i) => r.counts[i]) })),
    totals: idx.map((i) => data.totals[i]),
    frozenMonths,
    detailMonths,
    priorTotal: idx[0] > 0 ? data.totals[idx[0] - 1] : null,
  }
}
