// lib/movements/resolve-selection.ts
//
// Server-only: turn a bulk selection ("these ids" or "everything this filter
// matches, minus these exclusions") into the concrete Guard Movement rows a
// bulk action will touch (spec §5.3). Two steps, kept apart on purpose:
//
//   readGmRows     the READ step alone — ids or filter mode, the raw-read
//                  ceiling enforced on RAW rows, exclusions subtracted. No
//                  eligibility, no action cap. `recountGmSelection` uses it so
//                  the confirm dialog's number is "matching minus exclusions".
//   resolveGmRows  readGmRows + per-action eligibility + the 200-row action cap.
//
// Every failure is a returned `{ ok: false, error }` (never a short list): a
// failed page read, a failed guard-code lookup, a malformed filter, the read
// ceiling, the action cap.

import 'server-only'

import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  GM_BULK_CAP,
  GM_RESOLVE_READ_CAP,
  gmRowEligibility,
  type GmBulkAction,
  type GmRow,
} from '@/lib/movements/bulk-eligibility'
import { resolveGuardSearch, type GuardSearch } from '@/lib/movements/guard-search'
import { PRINT_BATCH_NOT_FOUND } from '@/lib/movements/print-batch-url'
import { GM_ALL_STATUSES, GM_OPEN_STATUSES, applyGmStatusFilter, deserializeGmFilter, type GmFilter } from '@/lib/movements/queue-filter'
import type { MovementStatus } from '@/lib/movements/transitions-data'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// The queue view is an invoker view over guard_movement_reports (`SELECT gmr.*, …`)
// so it exposes rbtd_is_discipline_case; it carries the guard's name but no
// guard_code, so a row's label is the name alone.
const VIEW = 'v_guard_movement_queue'
const GM_ROW_COLS = 'id, review_status, movement_type, rbtd_is_discipline_case, submitted_by, notes, guard_full_name'

/** Most ids an ids-mode selection may carry: a page-sized selection (the queue's per-page
 *  maximum is far below the 200-row action cap) with a margin. Larger id lists come from
 *  "select all matching", which is filter mode. */
export const GM_IDS_MODE_MAX = GM_BULK_CAP + 50

export const GM_READ_CEILING_ERROR = 'Too many movements match (more than 5,000). Refine the filter.'
export const GM_IDS_TOO_MANY_ERROR = 'Too many rows selected. Refine the selection.'
export const GM_READ_FAILED_ERROR = 'Could not read the movements. Try again.'
export const GM_INVALID_FILTER_ERROR = 'Invalid filter'
const GM_OVER_CAP_PREFIX = 'Too many rows ('
export const gmOverCapError = (n: number) => `${GM_OVER_CAP_PREFIX}${n}). Refine the filter to ≤ ${GM_BULK_CAP}.`
/** A "narrow the selection" refusal (the read ceiling, too many ids, or the action cap) as opposed to a failed read or a malformed selection. */
export const isGmLimitError = (e: string) =>
  e === GM_READ_CEILING_ERROR || e === GM_IDS_TOO_MANY_ERROR || e.startsWith(GM_OVER_CAP_PREFIX)

type ViewRow = {
  id: string
  review_status: MovementStatus
  movement_type: string
  rbtd_is_discipline_case: boolean | null
  submitted_by: string | null
  notes: string | null
  guard_full_name: string | null
}

function toGmRow(r: ViewRow): GmRow {
  return {
    id: r.id,
    review_status: r.review_status,
    movement_type: r.movement_type,
    rbtd_is_discipline_case: r.rbtd_is_discipline_case,
    submitted_by: r.submitted_by,
    notes: r.notes,
    ...(r.guard_full_name ? { label: r.guard_full_name } : {}),
  }
}

export type GmReadResult = { ok: true; rows: GmRow[] } | { ok: false; error: string }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readGmRows(supabase: any, selection: BulkSelection): Promise<GmReadResult> {
  // The selection arrives from a client over a server action: never trust its shape.
  const sel = selection as unknown
  if (!sel || typeof sel !== 'object') return { ok: false, error: 'Invalid selection' }
  const s = sel as { mode?: unknown; ids?: unknown; filter?: unknown; excludedIds?: unknown }
  const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

  if (s.mode === 'ids') {
    if (!isStrings(s.ids)) return { ok: false, error: 'Invalid selection' }
    const ids = Array.from(new Set(s.ids.filter(Boolean)))
    if (ids.length > GM_IDS_MODE_MAX) return { ok: false, error: GM_IDS_TOO_MANY_ERROR }
    try {
      const raw = await selectAllInChunks<ViewRow>(ids, (chunk) =>
        supabase.from(VIEW).select(GM_ROW_COLS).in('id', chunk),
      )
      return { ok: true, rows: uniqueById(raw).map(toGmRow) }
    } catch (e) {
      console.error('[gm-resolve] ids read failed', { error: e })
      return { ok: false, error: GM_READ_FAILED_ERROR }
    }
  }

  if (s.mode !== 'filter' || !s.filter || typeof s.filter !== 'object' || !isStrings(s.excludedIds)) {
    return { ok: false, error: 'Invalid selection' }
  }

  let filter
  try {
    filter = deserializeGmFilter(s.filter as never)
  } catch {
    return { ok: false, error: GM_INVALID_FILTER_ERROR }
  }

  try {
    // resolveGuardSearch THROWS on a lookup error: a name-only search must never
    // silently stand in for a name-or-code one, or "select all" changes meaning.
    const guardSearch = await resolveGuardSearch(supabase, filter.q)

    // The ceiling is checked on RAW rows read, per status as we go — never on the
    // post-exclusion count — because fetchAllRows' maxRows stops silently and rows
    // past it were never seen.
    const reads: ViewRow[][] = []
    let rawSoFar = 0
    // scope 'open' (the Queue's select-all) never reaches the folded Done lists.
    for (const status of filter.scope === 'open' ? GM_OPEN_STATUSES : GM_ALL_STATUSES) {
      const batch = await readGmStatusRows<ViewRow>(supabase, status, filter, guardSearch, {
        cols: GM_ROW_COLS,
        maxRows: GM_RESOLVE_READ_CAP + 1 - rawSoFar,
      })
      rawSoFar += batch.length
      if (rawSoFar > GM_RESOLVE_READ_CAP) return { ok: false, error: GM_READ_CEILING_ERROR }
      reads.push(batch)
    }

    // One row per id, the LATER read winning: sections are read one after another, so a
    // row another admin moved between two reads shows up in both, and the later read is
    // the newer snapshot. Only then subtract the exclusions.
    const excluded = new Set(s.excludedIds)
    const rows = uniqueById(reads.flat()).filter((r) => !excluded.has(r.id))
    return { ok: true, rows: rows.map(toGmRow) }
  } catch (e) {
    console.error('[gm-resolve] filter read failed', { error: e })
    return { ok: false, error: GM_READ_FAILED_ERROR }
  }
}

/** ONE section's read of the queue view under a filter: the single place the select-all resolver and the CSV
 *  export turn (status, filter, resolved guard search) into rows, so they cannot disagree on what "matches".
 *  `newestFirst` orders by created_at desc (fetchAllRows always appends the unique `id` tiebreak). */
export async function readGmStatusRows<R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  status: MovementStatus,
  filter: GmFilter,
  guardSearch: GuardSearch,
  opts: { cols: string; maxRows: number; newestFirst?: boolean },
): Promise<R[]> {
  return fetchAllRows<R>(
    () => {
      const q = applyGmStatusFilter(supabase.from(VIEW).select(opts.cols), status, filter, guardSearch)
      return opts.newestFirst ? q.order('created_at', { ascending: false }) : q
    },
    1000,
    { tiebreak: 'id', maxRows: opts.maxRows },
  )
}

/** Most rows the CSV export returns; one more is read per section so "more than this" is detectable. */
export const GM_EXPORT_CAP = 5000

export const GM_EXPORT_COLS =
  'id, movement_type, review_status, effective_date, expected_return, notes, created_at, reviewed_at, ao_control_no, training_warning, guard_id, guard_full_name, detachment_name'

export type GmExportViewRow = {
  id: string
  movement_type: string | null
  review_status: string | null
  effective_date: string | null
  expected_return: string | null
  notes: string | null
  created_at: string | null
  reviewed_at: string | null
  ao_control_no: string | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  training_warning: any
  guard_id: string | null
  guard_full_name: string | null
  detachment_name: string | null
}

/** A sortable string for a timestamptz as PostgREST prints it (UTC, `T` or space, `Z` or `+00:00`, microseconds with
 *  trailing zeros trimmed): fixed-width to the microsecond, so a plain string comparison orders exactly as Postgres does
 *  (Date.parse would round to milliseconds and tie rows the database ordered). A non-UTC offset, which the API does not
 *  emit, falls back to the millisecond instant. A null/unparseable value sorts oldest. */
export function gmTimestampKey(v: string | null | undefined): string {
  if (!v) return ''
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|[+-]00(?::?00)?)$/.exec(v)
  if (m) return `${m[1]}T${m[2]}.${(m[3] ?? '').padEnd(6, '0')}`
  const ms = Date.parse(v)
  return Number.isNaN(ms) ? '' : new Date(ms).toISOString().replace('Z', '000')
}

/** Everything a filter matches, for the CSV export: the SAME filter path as select-all (deserialize, fail-closed guard
 *  search, applyGmStatusFilter per section) with no exclusions. Each section is read newest first up to CAP + 1; the
 *  sections are merged and sorted newest first (id as the tiebreak) and the first CAP kept, so the cap keeps the
 *  GLOBALLY newest rows, never whatever the first sections spent a shared budget on. Throws on a malformed filter or a
 *  failed read (never a short list). */
export async function readGmExportRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  rawFilter: unknown,
): Promise<{ rows: GmExportViewRow[]; truncated: boolean }> {
  let filter: GmFilter
  try {
    filter = deserializeGmFilter(rawFilter as never)
  } catch {
    throw new Error(GM_INVALID_FILTER_ERROR)
  }
  const guardSearch = await resolveGuardSearch(supabase, filter.q)
  const reads: GmExportViewRow[][] = []
  for (const status of GM_ALL_STATUSES) {
    reads.push(
      await readGmStatusRows<GmExportViewRow>(supabase, status, filter, guardSearch, {
        cols: GM_EXPORT_COLS,
        maxRows: GM_EXPORT_CAP + 1,
        newestFirst: true,
      }),
    )
  }
  // One row per id, the later read winning (same rule as the select-all read), then the global order.
  const byId = new Map<string, GmExportViewRow>()
  for (const r of reads.flat()) byId.set(r.id, r)
  const merged = Array.from(byId.values())
  merged.sort((a, b) => {
    const ka = gmTimestampKey(a.created_at)
    const kb = gmTimestampKey(b.created_at)
    return ka < kb ? 1 : ka > kb ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return { rows: merged.slice(0, GM_EXPORT_CAP), truncated: merged.length > GM_EXPORT_CAP }
}

/** Collapse to one row per id; a later occurrence replaces an earlier one. */
function uniqueById(rows: ViewRow[]): ViewRow[] {
  const m = new Map<string, ViewRow>()
  for (const r of rows) m.set(r.id, r)
  return Array.from(m.values())
}

export type GmSkipped = { id: string; reason: string; status: MovementStatus | null; label?: string }
export type GmResolveResult =
  | {
      ok: true
      /** Non-excluded matching rows (what `recountGmSelection` returns). */
      matched: number
      eligible: (GmRow & { fromStatus: MovementStatus })[]
      skipped: GmSkipped[]
    }
  | { ok: false; error: string }

export async function resolveGmRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  selection: BulkSelection,
  action: GmBulkAction,
): Promise<GmResolveResult> {
  const read = await readGmRows(supabase, selection)
  if (!read.ok) return read

  const eligible: (GmRow & { fromStatus: MovementStatus })[] = []
  const skipped: GmSkipped[] = []
  for (const row of read.rows) {
    const e = gmRowEligibility(action, row)
    if (e.ok) eligible.push({ ...row, fromStatus: e.fromStatus })
    else skipped.push({ id: row.id, reason: e.reason, status: row.review_status, ...(row.label ? { label: row.label } : {}) })
  }
  // An explicitly ticked id with no row any more (deleted by another admin, or not visible to this one) must not vanish:
  // it is a skipped row with a null status, so a run that processed nothing can never read as a clean success. The
  // runner's lost-response reconcile reads it back as "missing" (status null) -> "Outcome unknown", never "not changed".
  if ((selection as { mode?: unknown }).mode === 'ids') {
    const seen = new Set(read.rows.map((r) => r.id))
    const requested = Array.from(new Set((selection as { ids: string[] }).ids.filter(Boolean)))
    for (const id of requested) if (!seen.has(id)) skipped.push({ id, reason: PRINT_BATCH_NOT_FOUND, status: null })
  }
  // The cap counts ELIGIBLE rows (after eligibility and exclusions) — never a silent truncation.
  if (eligible.length > GM_BULK_CAP) return { ok: false, error: gmOverCapError(eligible.length) }
  return { ok: true, matched: read.rows.length, eligible, skipped }
}
