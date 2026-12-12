// lib/movements/queue-filter.ts
//
// ONE definition of "which Guard Movement queue rows does this filter match",
// shared by the queue page (app/dashboard/admin/deployment/guard-movement/
// page.tsx) and the bulk "select all matching" resolver (a server action).
// The page cannot drift from the resolver because both call
// `applyGmStatusFilter`; a source-pin test fails if the page ever re-inlines
// the per-status date filters.
//
// Client-safe: no 'use server', no server-only imports (the client reads the
// types and `describeGmFilter`). The only runtime imports are pure helpers.
//
// "Today" is passed IN to `parseGmFilter` (the page threads
// `getRequestTodayPHT()`), and `deserializeGmFilter` NEVER reads the clock: the
// default-to-today ranges are frozen into the serialized filter when the user
// clicks "select all", so a select-all that crosses PHT midnight still means
// the day the admin was looking at.

import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { applyGuardSearch, type GuardSearch } from '@/lib/movements/guard-search'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { GM_SOURCE_IMPORT_RETURNS, importReturnsChipLabel, parseImportReturns, type GmImportReturns } from '@/lib/movements/import-returns-filter'
import { ROSTER_IMPORT_NOTES_PREFIX, SYSTEM_FILED_RETURN_TYPES } from '@/lib/movements/system-filed'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import type { MovementStatus } from '@/lib/movements/transitions-data'

/** Every section the page RENDERS (spec §5.2 "every section the page shows"), in
 *  the page's section order. The standalone `back_to_duty` section is
 *  deliberately NOT rendered (it only held fulfilled RBTDs, now the linked
 *  `deployed` AO), so it is not here; it stays a `GmDatedStatus` because the
 *  page still queries it (parent-leave resolution) and parses its date range. */
export const GM_ALL_STATUSES = [
  'pending',
  'needs_review',
  'flagged',
  'acknowledged',
  'approved_back_to_duty',
  'deployed',
  'borrowed',
  'cancelled',
  'withdrawn',
] as const

/** The three back-to-duty-request (RBTD) sections the Queue page renders above the approvals. Each holds the rows of the
 *  status it is named for, restricted to `movement_type = request_back_to_duty`; the matching "Other" section holds the
 *  same status for every OTHER type. Ids never contain ':' (they become HTML ids). */
export const GM_RBTD_SECTION_IDS = ['rbtd_pending', 'rbtd_needs_review', 'rbtd_flagged'] as const
export type GmSectionId = (typeof GM_RBTD_SECTION_IDS)[number] | (typeof GM_ALL_STATUSES)[number]

/** Page order of every rendered section. */
export const GM_SECTION_ORDER: readonly GmSectionId[] = [
  'rbtd_pending',
  'rbtd_needs_review',
  'rbtd_flagged',
  'approved_back_to_duty',
  'pending',
  'needs_review',
  'flagged',
  'acknowledged',
  'deployed',
  'borrowed',
  'cancelled',
  'withdrawn',
]

/** The row status a section holds (an RBTD section holds its namesake status). */
export function gmSectionStatus(id: GmSectionId): MovementStatus {
  return (id.startsWith('rbtd_') ? id.slice('rbtd_'.length) : id) as MovementStatus
}

/** Statuses "select all matching" covers with scope 'open' (the lists that still await an action). */
export const GM_OPEN_STATUSES = ['pending', 'needs_review', 'flagged', 'approved_back_to_duty'] as const

/** The statuses whose section carries its own date range. */
export type GmDatedStatus =
  | 'pending'
  | 'needs_review'
  | 'flagged'
  | 'acknowledged'
  | 'approved_back_to_duty'
  | 'back_to_duty'
  | 'deployed'

/** '' = no bound; non-empty values are explicit YYYY-MM-DD PHT dates. */
export type GmDateRange = { from: string; to: string }

export interface GmFilter {
  /** 'all' or a movement_type. */
  type: string
  det: string | null
  q: string
  dates: Record<GmDatedStatus, GmDateRange>
  /** [X2] Only the returns a roster import run filed (system actor, import notes, AO/borrowed, created inside the run's
   *  span). Absent = no narrowing. While it is on, no section defaults to today: the run is usually days old. */
  importReturns?: GmImportReturns
  /** 'open' = "select all matching" reads only `GM_OPEN_STATUSES` (never the folded Done lists). Absent = every status.
   *  Never set on the CSV export's filter. */
  scope?: 'open'
}

type DatedSpec = {
  /** The page's URL param names for this section's range. */
  fromKey: string
  toKey: string
  col: 'reviewed_at' | 'created_at' | 'effective_date'
  /** Omitted `from` defaults to today (an explicit empty string = cleared). */
  defaultToday: boolean
}

// Acknowledged + Flagged + the RBTD sections key off reviewed_at (when the admin
// took action); Pending / Needs review key off created_at (when the row was
// filed — they have not been reviewed yet); Deployed keys off effective_date
// (the AO's effective day — the locked day-attribution, so the list matches the
// stats panel + report; a `date` column, compared directly to YYYY-MM-DD).
const DATED: Record<GmDatedStatus, DatedSpec> = {
  acknowledged:          { fromKey: 'from',                       toKey: 'to',                       col: 'reviewed_at',    defaultToday: true },
  approved_back_to_duty: { fromKey: 'approved_back_to_duty_from', toKey: 'approved_back_to_duty_to', col: 'reviewed_at',    defaultToday: false },
  back_to_duty:          { fromKey: 'back_to_duty_from',          toKey: 'back_to_duty_to',          col: 'reviewed_at',    defaultToday: true },
  deployed:              { fromKey: 'deployed_from',              toKey: 'deployed_to',              col: 'effective_date', defaultToday: true },
  flagged:               { fromKey: 'flagged_from',               toKey: 'flagged_to',               col: 'reviewed_at',    defaultToday: false },
  pending:               { fromKey: 'pending_from',               toKey: 'pending_to',               col: 'created_at',     defaultToday: false },
  needs_review:          { fromKey: 'needs_review_from',          toKey: 'needs_review_to',          col: 'created_at',     defaultToday: false },
}

const DATED_STATUSES = Object.keys(DATED) as GmDatedStatus[]

const DATED_LABEL: Record<GmDatedStatus, string> = {
  pending: 'Pending',
  needs_review: 'Needs review',
  flagged: 'Flagged',
  acknowledged: 'Acknowledged',
  approved_back_to_duty: 'Approved back to duty',
  back_to_duty: 'Back to duty',
  deployed: 'Deployed',
}

/** Parse the page's search params. Pure: `today` (a PHT YYYY-MM-DD) is the only
 *  clock input. Values are taken as given — the page has always passed them
 *  straight to the query — so a malformed date is the caller's to reject
 *  (`deserializeGmFilter` does). */
export function parseGmFilter(sp: Record<string, string | undefined>, today: string): GmFilter {
  const dates = {} as Record<GmDatedStatus, GmDateRange>
  const importReturns = parseImportReturns(sp)
  for (const status of DATED_STATUSES) {
    const d = DATED[status]
    const rawFrom = sp[d.fromKey]
    dates[status] = {
      from: rawFrom === undefined ? (d.defaultToday && !importReturns ? today : '') : rawFrom,
      to: sp[d.toKey] ?? '',
    }
  }
  return { type: sp.type ?? 'all', det: sp.det || null, q: sp.q ?? '', dates, ...(importReturns ? { importReturns } : {}) }
}

/** Flat, JSON-safe form for a bulk request: `{ type, det, q, <status>_from,
 *  <status>_to … }` — every dated status, every bound explicit. */
export function serializeGmFilter(f: GmFilter): SerializedFilter {
  const out: SerializedFilter = { type: f.type, det: f.det, q: f.q }
  for (const status of DATED_STATUSES) {
    out[`${status}_from`] = f.dates[status].from
    out[`${status}_to`] = f.dates[status].to
  }
  if (f.scope) out.scope = f.scope
  if (f.importReturns) {
    out.source = GM_SOURCE_IMPORT_RETURNS
    out.created_from = f.importReturns.from
    out.created_to = f.importReturns.to
    if (f.importReturns.runDay) out.run_day = f.importReturns.runDay
  }
  return out
}

/** A date the page itself can filter on: spelled YYYY-MM-DD and accepted by
 *  `phtDayBoundsUtc` (the parse the page runs on every bound). 2026-02-30 rolls
 *  over there, so it is accepted exactly as the page accepts it; 2026-13-40
 *  throws (Invalid Date) and is rejected. */
function isPageDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  try {
    phtDayBoundsUtc(s)
    return true
  } catch {
    return false
  }
}

const INVALID = 'Invalid filter'

/** Inverse of `serializeGmFilter`. Never reads the clock. Accepts every value the
 *  page's own URL parser accepts (any `type` / `det` string, a `q` of any
 *  length) so select-all never says "Invalid filter" on a URL the page renders
 *  fine; rejects only structurally invalid input — the wrong shape, wrong types,
 *  an unknown or missing key, or a date the page's own parse rejects. Throws `Error('Invalid filter')`. */
export function deserializeGmFilter(s: SerializedFilter): GmFilter {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(INVALID)

  const allowed = new Set<string>(['type', 'det', 'q', 'scope', 'source', 'created_from', 'created_to', 'run_day'])
  for (const status of DATED_STATUSES) {
    allowed.add(`${status}_from`)
    allowed.add(`${status}_to`)
  }
  for (const key of Object.keys(s)) if (!allowed.has(key)) throw new Error(INVALID)

  const { type, det, q } = s as Record<string, unknown>
  if (typeof type !== 'string') throw new Error(INVALID)
  if (det !== null && typeof det !== 'string') throw new Error(INVALID)
  if (typeof q !== 'string') throw new Error(INVALID)

  const scope = (s as Record<string, unknown>).scope
  if (scope !== undefined && scope !== 'open') throw new Error(INVALID)

  const dates = {} as Record<GmDatedStatus, GmDateRange>
  for (const status of DATED_STATUSES) {
    const from = (s as Record<string, unknown>)[`${status}_from`]
    const to = (s as Record<string, unknown>)[`${status}_to`]
    if (typeof from !== 'string' || typeof to !== 'string') throw new Error(INVALID)
    if ((from !== '' && !isPageDate(from)) || (to !== '' && !isPageDate(to))) throw new Error(INVALID)
    dates[status] = { from, to }
  }

  // [X2] all three keys or none (`run_day` is optional, but a lone or bad one counts as a narrowing). A half-set or
  // malformed narrowing is refused, never dropped: dropping it would widen a bulk run to rows the admin never saw.
  const rec = s as Record<string, unknown>
  const hasImport =
    rec.source !== undefined || rec.created_from !== undefined || rec.created_to !== undefined || rec.run_day !== undefined
  const importReturns = hasImport ? parseImportReturns(rec) : undefined
  if (hasImport && !importReturns) throw new Error(INVALID)
  return { type, det: det || null, q, dates, ...(importReturns ? { importReturns } : {}), ...(scope === 'open' ? { scope } : {}) }
}

/** Chain one section's filter onto a `v_guard_movement_queue` builder: the
 *  status, that section's date range, the movement type, the detachment and the
 *  guard name/code search. Everything EXCEPT `.select`, `.order` and `.range`
 *  (the page owns those). Bounds go through `phtDayBoundsUtc` so a picked PHT day
 *  maps to PHT midnight–midnight in UTC, not UTC midnight. */
export function applyGmStatusFilter<Q>(q: Q, status: MovementStatus, f: GmFilter, guardSearch: GuardSearch): Q {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let b = (q as any).eq('review_status', status)
  const d = (DATED as Record<string, DatedSpec | undefined>)[status]
  if (d) {
    const r = f.dates[status as GmDatedStatus]
    if (d.col === 'effective_date') {
      if (r.from) b = b.gte('effective_date', r.from)
      if (r.to) b = b.lte('effective_date', r.to)
    } else {
      if (r.from) b = b.gte(d.col, phtDayBoundsUtc(r.from).gteUtc)
      if (r.to) b = b.lte(d.col, phtDayBoundsUtc(r.to).lteUtc)
    }
  }
  // The Borrowed section lists ACTIVE loans only: a returned loan keeps
  // review_status='borrowed' and just gains returned_at.
  if (status === 'borrowed') b = b.is('returned_at', null)
  if (f.type !== 'all') b = b.eq('movement_type', f.type)
  if (f.det) b = b.eq('detachment_id', f.det)
  if (f.importReturns) {
    b = b
      .eq('submitted_by', SYSTEM_ACTOR_ID)
      .like('notes', `${ROSTER_IMPORT_NOTES_PREFIX}%`)
      .in('movement_type', [...SYSTEM_FILED_RETURN_TYPES])
      .gte('created_at', f.importReturns.from)
      .lte('created_at', f.importReturns.to)
  }
  return applyGuardSearch(b, guardSearch) as Q
}

/** One RENDERED section's filter: the status filter of the status it holds, plus the movement-type split. An RBTD section
 *  keeps only request_back_to_duty rows; the Other pending / needs_review / flagged sections keep everything else, so an
 *  RBTD row is listed exactly once. A `type` filter other than request_back_to_duty makes an RBTD section an impossible
 *  pair (two different movement_type equalities): PostgREST returns 0 rows, never an error. */
export function applyGmSectionFilter<Q>(q: Q, id: GmSectionId, f: GmFilter, guardSearch: GuardSearch): Q {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let b: any = applyGmStatusFilter(q, gmSectionStatus(id), f, guardSearch)
  if (id.startsWith('rbtd_')) b = b.eq('movement_type', 'request_back_to_duty')
  else if (id === 'pending' || id === 'needs_review' || id === 'flagged') b = b.neq('movement_type', 'request_back_to_duty')
  return b as Q
}

/** One-line summary of what a filter narrows to, for the select-all confirm
 *  dialog. Lists only what is set; the per-section date ranges are labelled by
 *  section because each section carries its own. */
export function describeGmFilter(f: GmFilter, labels: { detName?: string | null }): string {
  const parts: string[] = []
  if (f.type !== 'all') parts.push(`Type: ${MOVEMENT_LABEL[f.type] ?? f.type}`)
  if (f.det) parts.push(`Detachment: ${labels.detName || 'selected detachment'}`)
  if (f.importReturns) parts.push(importReturnsChipLabel(f.importReturns))
  if (f.q.trim()) parts.push(`Search: “${f.q.trim()}”`)
  for (const status of DATED_STATUSES) {
    const { from, to } = f.dates[status]
    if (!from && !to) continue
    const range = from && to ? `${from} to ${to}` : from ? `from ${from}` : `up to ${to}`
    parts.push(`${DATED_LABEL[status]}: ${range}`)
  }
  if (f.scope === 'open') parts.push('Open lists only')
  return parts.length ? parts.join(' · ') : 'All movements'
}
