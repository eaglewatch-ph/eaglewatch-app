// Pure URL-state parsing + serialization + row filtering / sorting for the
// Allowance Review report page. Kept in lib/ (not the app/ route directory)
// so it can be unit-tested without a Next.js test harness.

import type { Position } from '@/lib/allowance/types'

export type ReviewTab = 'by-supervisor' | 'by-client'

export interface ReviewFilters {
  tab: ReviewTab
  clientId: string | null
  city: string | null
  position: Position | null
  nonzeroOnly: boolean
  asOf: string  // YYYY-MM-DD, in PHT
  /** Name, guard code or detachment search (By Supervisor only; the client roll-up ignores it). */
  q?: string
}

// Position short codes used in the URL.
const POSITION_FROM_SHORT: Record<string, Position> = {
  DC: 'Detachment Commander',
  ADC: 'Assistant Detachment Commander',
  SPV: 'Supervisor',
  SIC: 'Supervisor Reliever',
  SM: 'Safety Marshal',
  CCTV: 'CCTV',
  SA: 'Security Assistant',
}
const POSITION_TO_SHORT: Record<Position, string> = {
  'Detachment Commander': 'DC',
  'Assistant Detachment Commander': 'ADC',
  'Supervisor': 'SPV',
  'Supervisor Reliever': 'SIC',
  'Safety Marshal': 'SM',
  'CCTV': 'CCTV',
  'Security Assistant': 'SA',
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** A day that exists: JS rolls 2026-02-31 over to March, so the noon-UTC parse must round-trip. The database refuses the others. */
function isRealDate(ymd: string): boolean {
  if (!ISO_DATE_RE.test(ymd) || ymd.startsWith('0000')) return false
  const d = new Date(`${ymd}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(ymd)
}

/**
 * The default filters. `today` is REQUIRED (no clock-reading default): this
 * module is imported by a 'use client' file, so it can't read the request
 * clock, and a module-level const would freeze "today" at process start. A
 * server caller passes `getRequestTodayPHT()`; a client caller `useToday()`.
 */
export function defaultReviewFilters(today: string): ReviewFilters {
  return {
    tab: 'by-supervisor',
    clientId: null,
    city: null,
    position: null,
    nonzeroOnly: true,
    asOf: today,
  }
}

type SearchRecord = Record<string, string | string[] | undefined>

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v
}

export function parseReviewFilters(search: SearchRecord, today: string): ReviewFilters {
  const tabRaw = first(search.tab)
  const tab: ReviewTab = tabRaw === 'by-client' ? 'by-client' : 'by-supervisor'

  const clientId = first(search.client) ?? null
  const city = first(search.city) ?? null

  const positionRaw = first(search.position)
  const position: Position | null = positionRaw ? POSITION_FROM_SHORT[positionRaw] ?? null : null

  const nonzeroRaw = first(search.nonzero)
  const nonzeroOnly = nonzeroRaw === '0' ? false : true

  const asOfRaw = first(search.asOf)
  const asOf = asOfRaw && isRealDate(asOfRaw) ? asOfRaw : today

  const q = first(search.q)?.trim()

  return { tab, clientId, city, position, nonzeroOnly, asOf, ...(q ? { q } : {}) }
}

export function serializeReviewFilters(filters: ReviewFilters, today: string): Record<string, string> {
  const defaults = defaultReviewFilters(today)
  const out: Record<string, string> = {}
  if (filters.tab !== defaults.tab) out.tab = filters.tab
  if (filters.clientId) out.client = filters.clientId
  if (filters.city) out.city = filters.city
  if (filters.position) out.position = POSITION_TO_SHORT[filters.position]
  if (filters.nonzeroOnly !== defaults.nonzeroOnly) {
    out.nonzero = filters.nonzeroOnly ? '1' : '0'
  }
  if (filters.asOf !== defaults.asOf) out.asOf = filters.asOf
  if (filters.q?.trim()) out.q = filters.q.trim()
  return out
}

export interface ReviewRowForFilter {
  client_id: string | null
  city: string | null
  position: Position | null
  excess_lacking: number | null
  /** Searched by `q`. */
  full_name?: string | null
  guard_code?: string | null
  detachment_name?: string | null
}

export function matchesReviewFilter(row: ReviewRowForFilter, filter: ReviewFilters): boolean {
  if (filter.clientId && row.client_id !== filter.clientId) return false
  if (filter.city) {
    const needle = filter.city.toLowerCase()
    const hay = (row.city ?? '').toLowerCase()
    if (!hay.includes(needle)) return false
  }
  if (filter.position && row.position !== filter.position) return false
  if (filter.q) {
    const needle = filter.q.toLowerCase()
    if (![row.full_name, row.guard_code, row.detachment_name].some((v) => v?.toLowerCase().includes(needle))) return false
  }
  if (filter.nonzeroOnly) {
    if (row.excess_lacking === null || row.excess_lacking === 0) return false
  }
  return true
}

export function sortByAbsExcessDesc<T extends { excess_lacking: number | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const ax = a.excess_lacking === null ? -Infinity : Math.abs(a.excess_lacking)
    const bx = b.excess_lacking === null ? -Infinity : Math.abs(b.excess_lacking)
    return bx - ax
  })
}

// --- Roll-up by client (for the By Client tab) -----------------------------

export interface RollupInputRow {
  detachment_id: string
  employee_id: string
  client_id: string | null
  // Nullable: a detachment can have client_id but a null client_name if the
  // clients FK row is missing (rare data drift). rollUpByClient already
  // falls back to '(Unassigned)' when client_id is null.
  client_name: string | null
  standard: string | 'Pro-Rated' | null
  client_subsidized: string | null
  agency_subsidized: string | null
  total_actual: number | null
  excess_lacking: number | null
  /** Pool-aware attribution (plan E2, E-R4). Set ONLY on pooled rows: the pooled actual sits on the MAIN row and a counted-on-main
   *  sub row attributes nothing. Absent (undefined) = a plain row: roll-ups read its own stored strings as always. */
  attributed_client?: number | null
  attributed_agency?: number | null
  /** The detachment group (pool) the row's detachment belongs to: the main's id for a pooled main or any of its subs, else the
   *  row's own detachment (ReviewRow.pool_key, from pool membership — every position, paid by the pool or not).
   *  "# Sup." counts each person ONCE per pool (pool-scope.ts R2: one person across the whole pool, however many of its
   *  detachments they are assigned on), so a DC on the main and five subs is one supervisor, not six. */
  pool_key: string
}

export interface ClientRollup {
  client_id: string | null
  client_name: string
  detachment_count: number
  supervisor_count: number
  total_client: number
  total_agency: number
  total_actual: number
  total_standard: number
  total_excess: number
}

function asNumber(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0
  const n = typeof v === 'number' ? v : parseFloat(v)
  return Number.isFinite(n) ? n : 0
}

export function rollUpByClient(rows: RollupInputRow[]): ClientRollup[] {
  type Bucket = {
    client_id: string | null
    client_name: string
    detachmentIds: Set<string>
    supervisorKeys: Set<string>
    total_client: number
    total_agency: number
    total_actual: number
    total_standard: number
    total_excess: number
  }

  const buckets = new Map<string, Bucket>()
  for (const r of rows) {
    const key = r.client_id ?? '__unassigned__'
    let b = buckets.get(key)
    if (!b) {
      b = {
        client_id: r.client_id,
        client_name: r.client_id ? (r.client_name ?? '(Unknown client)') : '(Unassigned)',
        detachmentIds: new Set(),
        supervisorKeys: new Set(),
        total_client: 0,
        total_agency: 0,
        total_actual: 0,
        total_standard: 0,
        total_excess: 0,
      }
      buckets.set(key, b)
    }
    b.detachmentIds.add(r.detachment_id)
    b.supervisorKeys.add(`${r.pool_key}|${r.employee_id}`)
    b.total_client += asNumber(r.attributed_client !== undefined ? r.attributed_client : r.client_subsidized)
    b.total_agency += asNumber(r.attributed_agency !== undefined ? r.attributed_agency : r.agency_subsidized)
    b.total_actual += asNumber(r.total_actual)
    // 'Pro-Rated' is not numeric → contributes 0 via asNumber.
    b.total_standard += asNumber(r.standard)
    b.total_excess += asNumber(r.excess_lacking)
  }

  return Array.from(buckets.values())
    .map((b) => ({
      client_id: b.client_id,
      client_name: b.client_name,
      detachment_count: b.detachmentIds.size,
      supervisor_count: b.supervisorKeys.size,
      total_client: b.total_client,
      total_agency: b.total_agency,
      total_actual: b.total_actual,
      total_standard: b.total_standard,
      total_excess: b.total_excess,
    }))
    .sort((a, b) => b.total_client - a.total_client)
}

export type RollupSourceRow = ReviewRowForFilter & RollupInputRow
/** Pre-filter rows (city/position/client narrow the roll-up), roll up by client, then apply the "non-zero" toggle to the TOTALS.
 *  Attribution is pool-aware (attributed_client/agency): a filter that keeps the MAIN keeps the sub-held money; a filter that
 *  keeps only the SUB keeps none of it, so Client + Agency = Total for any selected population. Shared by the By Client page and
 *  its CSV export. */
export function buildClientRollups(rows: RollupSourceRow[], filters: ReviewFilters): { rolled: ClientRollup[]; visible: ClientRollup[] } {
  const filterWithoutNonzero: ReviewFilters = { ...filters, nonzeroOnly: false, q: undefined }
  const rolled = rollUpByClient(rows.filter((r) => matchesReviewFilter(r, filterWithoutNonzero)))
  return { rolled, visible: filters.nonzeroOnly ? rolled.filter((c) => c.total_excess !== 0) : rolled }
}
