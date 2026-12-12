// lib/reports/incident-sort.ts
//
// PURE in-memory sort for the Critical Incident dashboard tables. No
// `server-only` — the page hands the whole (already-filtered) row set to a
// client component, so sorting happens in the browser over `props.rows`.
//
// Sorting MUST run over the full section before paging, otherwise page 2 would
// be a slice of the unsorted array. `IncidentTable` calls this on `rows`, then
// slices — never the other way round.
//
// Twin of `lib/training/dashboard-sort.ts`; same missing-values-last and
// unique-tiebreak rules, different row shape.

import type { SortState } from '@/lib/queue-page/sort'
import type { IncidentRow } from '@/components/reports/IncidentTable'

/** Sort keys the incident tables support, mapped to how their values compare.
 *  Keys mirror the `sortKey` on each `<th>` in IncidentTable — add a header
 *  there and an entry here together, or the column becomes an inert label. */
export const INCIDENT_SORT_KINDS = {
  incidentRef: 'text',
  risk: 'risk',
  detachment: 'text',
  incidentType: 'text',
  incidentDate: 'date',
  reportedAt: 'date',
  resolvedAt: 'date',
  days: 'days',
  saName: 'text',
  owner: 'text',
} as const satisfies Record<string, 'text' | 'date' | 'risk' | 'days'>

export type IncidentSortKey = keyof typeof INCIDENT_SORT_KINDS

export function isIncidentSortKey(key: string): key is IncidentSortKey {
  return key in INCIDENT_SORT_KINDS
}

/**
 * Severity order for the `risk` key — most critical first when ascending.
 *
 * ⚠️ **Code Blue is the MOST critical band, not Code Red** — that is the
 * agency's own scale (see RISK_BAND_LABELS in the incident email template:
 * blue = "HIGHLY CRITICAL", red = "HIGH RISK"). Don't "fix" this to put red
 * on top. Alphabetical would give blue/green/orange/red, which is meaningless.
 */
const RISK_ORDER: Record<string, number> = {
  blue: 0,
  red: 1,
  orange: 2,
  green: 3,
}

/** Whole days between two instants, floored at 0 — mirrors IncidentTable's
 *  `daysBetween` so the sorted order always matches the number on screen. */
function daysBetween(from: string, to: number): number | null {
  const start = Date.parse(from)
  if (Number.isNaN(start)) return null
  return Math.max(0, Math.floor((to - start) / (1000 * 60 * 60 * 24)))
}

function textValue(v: string | null | undefined): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.toLowerCase() : null
}

function dateValue(v: string | null | undefined): number | null {
  if (typeof v !== 'string' || v === '') return null
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : t
}

export interface IncidentSortOptions {
  /** Resolved sections measure days-to-close (created → resolved); active
   *  sections measure days-still-open (created → now). Same column slot, two
   *  different meanings — the caller already knows which table it is. */
  resolved: boolean
  /** Server-computed (Date.now()) — the caller MUST pass its own render-time
   *  `now` rather than let this default to Date.now(), or the "days" sort
   *  order (computed during render) can disagree between the server HTML and
   *  the device clock and fail hydration. Also makes the ordering
   *  deterministic under test. */
  now: number
}

/** Comparable scalar for one row + sort key. `null` means "missing" and always
 *  sorts LAST, in either direction. */
function valueFor(
  row: IncidentRow,
  key: IncidentSortKey,
  opts: IncidentSortOptions,
): string | number | null {
  switch (key) {
    // Refs are zero-padded and sequential within a year (INC-2026-078), so a
    // plain text compare is also chronological by filing order.
    case 'incidentRef':
      return textValue(row.incident_ref)
    case 'detachment':
      return textValue(row.detachments?.name)
    case 'incidentType':
      return textValue(row.incident_type)
    case 'saName':
      return textValue(row.security_assistants?.full_name)
    // Sorts by the owner's real name, deliberately not by what the cell shows:
    // ownerLabel() renders a viewer's own cases as 'You', but sorting on that
    // would move those rows to wherever 'Y' falls and shuffle the list per
    // viewer. A viewer's own rows still group together under their real name.
    case 'owner':
      return textValue(row.owner?.full_name ?? (row.assigned_to ? 'Owner' : null))
    case 'incidentDate':
      return dateValue(row.incident_date)
    case 'reportedAt':
      return dateValue(row.created_at)
    case 'resolvedAt':
      return dateValue(row.resolved_at)
    case 'risk':
      // An unrecognised band sorts last rather than null — it IS a value, it
      // just isn't one of the four, so it shouldn't share the "no data" slot.
      return RISK_ORDER[row.risk_category] ?? Number.MAX_SAFE_INTEGER
    case 'days': {
      // A resolved row with no `resolved_at` has no closure duration to
      // measure — deliberately null (sorts last) rather than silently falling
      // back to "now", which would read as a still-open case.
      if (opts.resolved) {
        return row.resolved_at ? daysBetween(row.created_at, Date.parse(row.resolved_at)) : null
      }
      return daysBetween(row.created_at, opts.now)
    }
  }
}

/**
 * Return a NEW array sorted by `sort`. Unknown or absent sort → the input
 * order is preserved (returned as-is; callers must not mutate).
 *
 * Ties break on `id` so paging is deterministic — the same guarantee
 * `fetchAllRows`' unique tiebreak gives the loader. Without it two incidents
 * filed the same day could swap places between page 1 and page 2.
 */
export function sortIncidents(
  rows: IncidentRow[],
  sort: SortState,
  opts: IncidentSortOptions,
): IncidentRow[] {
  if (!sort || !isIncidentSortKey(sort.key)) return rows
  const key = sort.key
  const mult = sort.dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const av = valueFor(a, key, opts)
    const bv = valueFor(b, key, opts)
    // Missing values sink to the bottom regardless of direction — an incident
    // with no detachment shouldn't top the list just because you flipped to
    // descending.
    if (av === null && bv === null) return tiebreak(a, b)
    if (av === null) return 1
    if (bv === null) return -1
    let cmp: number
    if (typeof av === 'string' && typeof bv === 'string') cmp = av.localeCompare(bv)
    else cmp = (av as number) < (bv as number) ? -1 : (av as number) > (bv as number) ? 1 : 0
    return cmp !== 0 ? cmp * mult : tiebreak(a, b)
  })
}

function tiebreak(a: IncidentRow, b: IncidentRow): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
