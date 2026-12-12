// lib/uir/queue-filters.ts
// Pure helpers for the server-side UIR queue. No Supabase / next imports so
// they're trivially unit-testable.
import { addDaysPHT, diffDaysPHT, validPeriodParams } from '@/lib/datetime/pht'

export const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

export type UirStatus = 'pending' | 'for_revision' | 'approved' | 'rejected'

export type SortDir = 'asc' | 'desc'

/** Columns the queue can sort on. SA is excluded (client-derived lookup, not a
 *  guard_uirs column); ACTIONS is not a data column. `status` sorts by the
 *  per-status action date (statusDateColumn) — see resolveUirOrder. */
export type UirSortKey =
  | 'guard' | 'detachment' | 'risk' | 'incident_type' | 'submitted' | 'incident' | 'status'

export const UIR_SORT_KEYS: UirSortKey[] =
  ['guard', 'detachment', 'risk', 'incident_type', 'submitted', 'incident', 'status']

/** A resolved PostgREST order spec: column + direction. Pure so it's
 *  unit-tested without Supabase. For sorts on an embedded to-one resource the
 *  column is the spelled-out `embed(column)` form (e.g. `guards(full_name)`),
 *  which orders the TOP-LEVEL rows — the `{ referencedTable }` option would
 *  instead order the embedded array and leave the parent rows unsorted. */
export type UirOrder = { column: string; ascending: boolean }

/** The date column each status section orders + period-filters on. */
export function statusDateColumn(status: UirStatus): string {
  switch (status) {
    case 'pending':      return 'created_at'   // submitted
    case 'for_revision': return 'reviewed_at'
    case 'approved':     return 'approved_at'
    case 'rejected':     return 'rejected_at'
  }
}

/**
 * Map the URL sort key → a concrete PostgREST order spec for a given section.
 * No sort (or an unknown key) falls back to the section's per-status date
 * column, DESCENDING — the historical default ordering. `guard`/`detachment`
 * resolve to the embedded `embed(column)` order form (orders the parent rows by
 * the to-one related column); `status` sorts by the per-status action date so
 * "sort by status" means "by when the status was set".
 */
export function resolveUirOrder(status: UirStatus, sort: UirSortKey | undefined, dir: SortDir): UirOrder {
  const ascending = dir === 'asc'
  switch (sort) {
    case 'guard':         return { column: 'guards(full_name)', ascending }
    case 'detachment':    return { column: 'detachments(name)', ascending }
    case 'risk':          return { column: 'risk_category', ascending }
    case 'incident_type': return { column: 'incident_type', ascending }
    case 'submitted':     return { column: 'created_at', ascending }
    case 'incident':      return { column: 'incident_date', ascending }
    case 'status':        return { column: statusDateColumn(status), ascending }
    default:              return { column: statusDateColumn(status), ascending: false }
  }
}

/** SQL-safe sort column tokens the uir_queue_section RPC whitelists. Distinct
 *  from UirOrder (PostgREST embed form) — these map to real columns on
 *  guard_uirs / its joined tables inside the function. */
export type UirSqlSortCol =
  | 'guard_name' | 'detachment_name' | 'risk_category' | 'incident_type'
  | 'created_at' | 'incident_date' | 'reviewed_at' | 'approved_at' | 'rejected_at'

/**
 * RPC counterpart of resolveUirOrder. Maps the URL sort key → an SQL-safe
 * column token the uir_queue_section RPC understands. `status`/default reuse
 * statusDateColumn so the per-status date ordering matches the historical
 * default exactly.
 */
export function resolveUirSqlOrder(
  status: UirStatus, sort: UirSortKey | undefined, dir: SortDir,
): { col: UirSqlSortCol; ascending: boolean } {
  const ascending = dir === 'asc'
  switch (sort) {
    case 'guard':         return { col: 'guard_name', ascending }
    case 'detachment':    return { col: 'detachment_name', ascending }
    case 'risk':          return { col: 'risk_category', ascending }
    case 'incident_type': return { col: 'incident_type', ascending }
    case 'submitted':     return { col: 'created_at', ascending }
    case 'incident':      return { col: 'incident_date', ascending }
    case 'status':        return { col: statusDateColumn(status) as UirSqlSortCol, ascending }
    default:              return { col: statusDateColumn(status) as UirSqlSortCol, ascending: false }
  }
}

const MAX_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 10
const MAX_PAGE = 9999 // safety valve: DB returns 0 rows long before this; bounds OFFSET against a malformed/hostile URL

function toPage(v: string | null): number {
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= MAX_PAGE ? n : 1
}

export type UirQueueParams = {
  from?: string
  to?: string
  storeId?: string
  saId?: string
  guard: string
  sort?: UirSortKey
  dir: SortDir
  pages: { pending: number; for_revision: number; rejected: number; approved: number }
  pageSize: number
  /** `ai=1`: the Pending section shows only UIRs with an undecided AI suggestion (server-computed id set).
   *  Strictly `'1'` — anything else (absent, `0`, `true`, `1,1`) is off. */
  ai: boolean
}

export function parseUirQueueParams(sp: URLSearchParams): UirQueueParams {
  const from = realDayParam(sp.get('from'))
  const to = realDayParam(sp.get('to'))
  const storeId = sp.get('store') || undefined
  const saId = sp.get('sa') || undefined
  const guard = (sp.get('guard') ?? '').trim()
  const rawSize = Number(sp.get('size'))
  const pageSize = Number.isInteger(rawSize) && rawSize >= 1
    ? Math.min(rawSize, MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE
  const rawSort = sp.get('sort')
  const sort = rawSort && (UIR_SORT_KEYS as string[]).includes(rawSort)
    ? (rawSort as UirSortKey)
    : undefined
  const dir: SortDir = sp.get('dir') === 'asc' ? 'asc' : 'desc'
  return {
    from, to, storeId, saId, guard, sort, dir,
    ai: sp.get('ai') === '1',
    pages: {
      pending: toPage(sp.get('p_pending')),
      for_revision: toPage(sp.get('p_for_revision')),
      rejected: toPage(sp.get('p_rejected')),
      approved: toPage(sp.get('p_approved')),
    },
    pageSize,
  }
}

/**
 * PostgREST `or()` clause restricting to a store/detachment scope.
 *
 * ⚠️ SA/supervisor scopes ONLY (currently ≤27 detachments each). Every id is
 * inlined into the request URL, so a client-wide or org-wide scope overruns the
 * query string: the request is truncated and PostgREST answers on a partial id
 * list — plausible-but-wrong rows, no error. An admin on McDonald's is 115
 * store + 223 detachment UUIDs (~13KB encoded), well past the limit.
 *
 * For an admin-wide scope use the `uir_queue_section` / `uir_scope_count` RPCs
 * (supabase/migrations/20260622120000_uir_queue_scope_rpcs.sql), which take the
 * id sets as `uuid[]` POST-body params. Remaining callers are safe because they
 * are gated on `!isAdmin` (app/api/export/uir/route.ts) or hand admins a `null`
 * scope instead (app/.../uir/approved/page.tsx).
 */
export function buildScopeOr(scope: { storeIds: string[]; detachmentIds: string[] }): string {
  const parts: string[] = []
  if (scope.storeIds.length > 0) parts.push(`store_id.in.(${scope.storeIds.join(',')})`)
  if (scope.detachmentIds.length > 0) parts.push(`detachment_id.in.(${scope.detachmentIds.join(',')})`)
  if (parts.length === 0) return `store_id.eq.${ZERO_UUID}`
  return parts.join(',')
}

/**
 * The PostgREST `.or()` filter for a NON-ADMIN SA's viewer scope over any relation
 * carrying `client_id` + `store_id` + `detachment_id` (`guard_uirs`,
 * `v_uir_shortfall_daily`).
 *
 * A head SA (`headClientIds`) sees the WHOLE client — 100+ stores and 200+ detachments
 * for McDonald's, which inlined into an `.or()` overruns the query string and truncates
 * silently. So the head arm rides on the denormalised `client_id` (1–2 ids), exactly
 * like the section filter (guard_uirs.client_id stays in sync when a store/detachment
 * changes client via 20261008150200_guard_uirs_client_id_resync), and only the ORDINARY assignments (`ownStoreIds` /
 * `ownDetachmentIds`, ≤~26) are listed by id. For a non-head SA this is identical to
 * `buildScopeOr({ storeIds, detachmentIds })`. Empty scope → the zero-uuid sentinel.
 */
export function buildSaScopeOr(access: {
  headClientIds: string[]
  ownStoreIds: string[]
  ownDetachmentIds: string[]
}): string {
  const parts: string[] = []
  if (access.headClientIds.length > 0) parts.push(`client_id.in.(${access.headClientIds.join(',')})`)
  const own = buildScopeOr({ storeIds: access.ownStoreIds, detachmentIds: access.ownDetachmentIds })
  if (own !== `store_id.eq.${ZERO_UUID}`) parts.push(own)
  if (parts.length === 0) return `store_id.eq.${ZERO_UUID}`
  return parts.join(',')
}

/**
 * YYYY-MM-DD → inclusive PHT day bounds (Asia/Manila, UTC+8, no DST).
 * Returns offset-form ISO strings; PostgREST/PostgreSQL parse these natively
 * as the same instant as the UTC form in lib/datetime/pht.ts:phtDayBoundsUtc,
 * with no Date round-trip needed.
 */
export function phtDayStart(day: string): string { return `${day}T00:00:00+08:00` }
export function phtDayEnd(day: string): string { return `${day}T23:59:59.999+08:00` }

const APPROVED_MAX_SIZE = 250
const APPROVED_DEFAULT_SIZE = 25

export type ApprovedUirParams = {
  storeId?: string
  saId?: string
  guard: string
  risk?: string
  from?: string
  to?: string
  page: number
  pageSize: number
}

/** A from/to URL param that is a strict, real YYYY-MM-DD (2026-02-31 and month 13 are not), else undefined: it then reads as
 *  absent, exactly as if the viewer had not set it. Unvalidated, phtDayStart/phtDayEnd put it into a timestamptz comparison
 *  and the query fails (the page's error screen). validPeriodParams is the repo's check; a one-day span asks only about the day. */
function realDayParam(v: string | null): string | undefined {
  return v && validPeriodParams(v, v, 0) ? v : undefined
}

export function parseApprovedUirParams(sp: URLSearchParams): ApprovedUirParams {
  const rawSize = Number(sp.get('size'))
  const pageSize = Number.isInteger(rawSize) && rawSize >= 1
    ? Math.min(rawSize, APPROVED_MAX_SIZE)
    : APPROVED_DEFAULT_SIZE
  return {
    storeId: sp.get('store') || undefined,
    saId: sp.get('sa') || undefined,
    guard: (sp.get('guard') ?? '').trim(),
    risk: sp.get('risk') || undefined,
    from: realDayParam(sp.get('from')),
    to: realDayParam(sp.get('to')),
    page: toPage(sp.get('page')),
    pageSize,
  }
}

/**
 * A night shift's duty day closes at 08:00 Manila the next morning: its UIRs written before 08:00 still count for it
 * (supabase v_uir_duty_day). Keep in step with the 8 in that view.
 */
export const NIGHT_SHIFT_CLOSE_HOUR = 8

/** The widest span the "Guards with no UIR" modal will ask SQL for (days, inclusive). */
export const NO_UIR_MAX_DAYS = 366

/** One row of `uir_shortfall_by_guard`: a guard with at least one lacking (< 2 UIR) duty day in the window. */
export type NoUirShortfallRow = {
  guard_id: string
  zero_days: number
  one_days: number
  last_missed_date: string
  last_store_id: string | null
  last_detachment_id: string | null
  /** The guard's current home detachment (employees.detachment_id): what the Deviations page's SA gate checks. */
  home_detachment_id: string | null
  /** Read only through a coverage window (the viewer covers this guard's site): shown, labelled, never the viewer's own compliance number. */
  view_only?: boolean
}

/** One row of `uir_shortfall_by_day`: the guards on duty that day and how many of them have none / one UIR. Only days with duty are returned.
 *  `duty_guards` only says "this day had duty": own and covered reads can count one guard twice, so it is never a headline. */
export type NoUirDayRow = { report_date: string; duty_guards: number; zero_guards: number; one_guards: number }

/** The effective No-UIR window as the client shows it (always the real bounds, never "All"). */
export type NoUirShortWindow = {
  from: string
  to: string
  /** No period was picked: the card/modal default to this month so far. */
  isDefault: boolean
  /** The default fell back to the month that just ended (today is the 1st, nothing finished yet this month). */
  previousMonth: boolean
  /** The picked range was wider than NO_UIR_MAX_DAYS; `from` was moved up. */
  capped: boolean
  /** The picked range reached the day still open (today; before 08:00 Manila also yesterday, whose night shift is still writing UIRs): it is left out. */
  todayExcluded: boolean
  /** The picked start is after the picked end (no RPC call). */
  invalid: boolean
  /** Nothing to count yet (the window starts today or later): no RPC call. */
  empty: boolean
}

/**
 * Resolve the No-UIR card/modal window from the page's `from`/`to` params. Pure: `today` is the request's Manila date and
 * `hourPHT` (0-23) its Manila hour, both from the SAME server instant (never a client clock).
 *
 * Today's duty is still in progress, so the window never includes today; and before 08:00 Manila yesterday's night shift is
 * still inside its day (its UIRs up to 07:59 count for it), so the last CLOSED day is then the day before yesterday. Both
 * absent ⇒ this Manila month up to the last closed day (the previous full month when this month has none yet),
 * `isDefault`. One-sided ranges: from only ⇒ from … the open day; to only ⇒ the 1st of to's month … to. Either end past the
 * last closed day is clamped to it (`todayExcluded`). Reversed ⇒ `invalid`. Wider than 366 days ⇒ `from` moves up (`capped`).
 */
export function noUirWindow(from: string | undefined, to: string | undefined, today: string, hourPHT: number): NoUirShortWindow {
  const yesterday = addDaysPHT(today, hourPHT < NIGHT_SHIFT_CLOSE_HOUR ? -2 : -1) // the last day whose duty has closed
  const firstOf = (d: string) => `${d.slice(0, 7)}-01`
  const base = { isDefault: false, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }

  if (!from && !to) {
    const monthStart = firstOf(today)
    if (monthStart <= yesterday) return { ...base, from: monthStart, to: yesterday, isDefault: true }
    // The 1st: this month has no finished day yet, so show the month that just ended.
    return { ...base, from: firstOf(yesterday), to: yesterday, isDefault: true, previousMonth: true }
  }

  if (from && to && from > to) return { ...base, from, to, invalid: true }

  const rawTo = to ?? today
  const todayExcluded = rawTo > yesterday
  const effTo = todayExcluded ? yesterday : rawTo
  const effFrom = from ?? firstOf(effTo)
  if (effFrom > effTo) return { ...base, from: effFrom, to: effTo, todayExcluded, empty: true }

  const capped = diffDaysPHT(effFrom, effTo) + 1 > NO_UIR_MAX_DAYS
  return {
    ...base,
    from: capped ? addDaysPHT(effTo, -(NO_UIR_MAX_DAYS - 1)) : effFrom,
    to: effTo,
    capped,
    todayExcluded,
  }
}

/** The `nuday` URL param (a day picked on the team calendar): a real YYYY-MM-DD inside the window, else null (nothing picked). */
export function parseNoUirDay(raw: string | undefined, win: NoUirShortWindow): string | null {
  if (win.invalid || win.empty || !raw) return null
  const day = realDayParam(raw)
  return day && day >= win.from && day <= win.to ? day : null
}
