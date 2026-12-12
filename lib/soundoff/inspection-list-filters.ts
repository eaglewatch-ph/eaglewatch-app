// lib/soundoff/inspection-list-filters.ts
//
// A sound-off row's "View all" link (and any bookmark of it) opens an
// inspection list with ?sa_id&from&to[&store_id]. The server filters the VISIT
// instant (inspected_at) on the exact timestamps. The dashboard's PHT day range
// (?start=&end=, also by visit instant, default: the last 14 days or the duty
// window's days) is read by the server too, so the list, stat cards, SA Activity,
// heatmap and CSV all come from one complete row set for that range.
import { addDaysPHT, addMonthsPHT, diffDaysPHT, formatShortDatePHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'

/** The URL params of a list page. `from`/`to` are the duty window (exact instants); `start`/`end` are the dashboard's PHT day
 *  range (YYYY-MM-DD), read by the server and written by the period chips. */
export type InspectionListFilters = { sa_id?: string; from?: string; to?: string; store_id?: string; start?: string; end?: string }

/** A full ISO-8601 timestamp: date + T + time, optional fractional seconds of
 *  any length, and a Z or ±HH:MM zone. Fully anchored. */
const FULL_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** A bound as one instant string, or undefined. A repeated query param arrives
 *  as string[] and is invalid: Array.toString() would make a one-element array
 *  look like a valid string. A full ISO-8601 timestamp that parses is returned
 *  UNCHANGED — the duty-window bounds are sa_soundoffs.submitted_at values
 *  (timestamptz, microseconds), and round-tripping them through Date would cut
 *  them to milliseconds, so a legacy report (inspected_at = submitted_at) at
 *  …00.123400Z could fall outside an upper bound of …00.123Z and "View all N
 *  reports" would disagree with the duty count. Date.parse accepts far more
 *  than Postgres does ("2026", "Oct 1 2026"), so anything else that parses is normalised to a UTC ISO instant. */
function normalizeBound(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  const ms = Date.parse(raw)
  if (Number.isNaN(ms)) return undefined
  return FULL_ISO.test(raw) ? raw : new Date(ms).toISOString()
}

/** The bound as an ISO instant when it parses, else undefined. The server
 *  query filters on this (a garbage or Postgres-unfriendly timestamp in
 *  .gte()/.lte() makes PostgREST error and the list silently empty), so the
 *  query, the banner and the range all agree. */
export function validWindowBound(iso?: string): string | undefined {
  return normalizeBound(iso)
}

/** True when the URL carries a duty window that is actually applied (at least
 *  one bound parses) — the condition for the "Showing reports from one
 *  sound-off duty window" banner. Same test as a non-null initial range. */
export function hasInspectionWindow(filters: InspectionListFilters): boolean {
  return normalizeBound(filters.from) !== undefined || normalizeBound(filters.to) !== undefined
}

/** Each bound independently: an empty `start` is an open lower bound (the
 *  dashboard treats '' as "no bound"); no `to` runs through `today`. */
export function initialRangeFromFilters(
  filters: InspectionListFilters,
  today: string,
): { start: string; end: string } | null {
  const from = normalizeBound(filters.from)
  const to = normalizeBound(filters.to)
  if (!from && !to) return null
  return {
    start: from ? phtDateOf(from) : '',
    end: to ? phtDateOf(to) : today,
  }
}

/** React key for the dashboard: a different URL window must REMOUNT it so its
 *  date state re-initialises. Next keeps client state across search-param-only
 *  navigations (layout-router), so without this "Show all" would keep the old
 *  window's dates. Ordinary refreshes keep the same key → user edits survive. */
export function inspectionFilterKey(filters: InspectionListFilters): string {
  // `start`/`end` are deliberately NOT part of the key: a range change must not remount the dashboard, so the search box and the
  // store / SA selections survive it.
  return [filters.sa_id, filters.from, filters.to, filters.store_id].map((v) => v ?? '').join('|')
}

// ---------------------------------------------------------------------------------------------------------------------
// Server-side date range (?start=&end=)
// ---------------------------------------------------------------------------------------------------------------------

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** One range param: undefined = absent (use the default), '' = an open bound, a real YYYY-MM-DD = that PHT day. Anything else
 *  (garbage, 2026-02-30, a repeated param that arrives as string[]) is treated as absent. */
function parseDayParam(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw === '') return ''
  if (!DAY.test(raw)) return undefined
  // A real calendar day: month 1-12 and a day the month has (2026-02-30 and month 13 are not).
  const [y, m, d] = raw.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1) return undefined
  return d <= new Date(Date.UTC(2000 + (y % 400), m, 0)).getUTCDate() ? raw : undefined
}

/** Days the list covers when no range is in the URL and no duty window applies. */
export const DEFAULT_RANGE_DAYS = 14

/** How far back an open or missing start reaches: the page never reads every inspection ever filed. Older days stay reachable through an
 *  explicit start (the custom date range). */
export const OPEN_START_MONTHS = 12

/** The start the "Last 12 months" chip applies, and the floor of an open start: `OPEN_START_MONTHS` before `date` (a PHT day). */
export function inspectionLookbackStart(date: string): string {
  return addMonthsPHT(date, -OPEN_START_MONTHS)
}

export type ResolvedInspectionRange = {
  /** PHT day; never open (an open start is floored, see resolveInspectionRange). */
  start: string
  /** PHT day, '' = no upper bound. */
  end: string
  /** Inclusive lower bound on inspected_at (PHT midnight of `start`). */
  gteUtc?: string
  /** EXCLUSIVE upper bound on inspected_at (PHT midnight of the day after `end`), absent when open. Not 23:59:59.999: inspected_at has
   *  microseconds, so a report in the last half-millisecond of a day would fall through the gap. */
  ltUtc?: string
}

/** The range the list opens on when the URL has no start/end: the duty window's PHT days (a window with no start is floored at 12 months
 *  before its end), else the last 14 days through `today`. */
export function baselineInspectionRange(filters: InspectionListFilters, today: string): { start: string; end: string } {
  const base = rawBaselineRange(filters, today)
  return base.start ? base : { ...base, start: inspectionLookbackStart(base.end || today) }
}

/** The baseline before the open-start floor: a to-only duty window keeps its empty start, so the resolver can floor it from the EFFECTIVE end. */
function rawBaselineRange(filters: InspectionListFilters, today: string): { start: string; end: string } {
  return initialRangeFromFilters(filters, today) ?? { start: addDaysPHT(today, -DEFAULT_RANGE_DAYS), end: today }
}

/** The calendar range every figure on the page is computed over, from the URL. Each of start / end independently: absent = the
 *  baseline's bound, a real day = that day, '' = open. An open END stays open; an open START is never unbounded: it reads from 12 months
 *  before the end (today when the end is open), so an old `?start=` link and the range shown on the page agree. `today` comes from the server. */
export function resolveInspectionRange(filters: InspectionListFilters, today: string): ResolvedInspectionRange {
  const base = rawBaselineRange(filters, today)
  const end = parseDayParam(filters.end) ?? base.end
  const start = (parseDayParam(filters.start) ?? base.start) || inspectionLookbackStart(end || today)
  return {
    start,
    end,
    ...(start ? { gteUtc: phtDayBoundsUtc(start).gteUtc } : {}),
    ...(end ? { ltUtc: phtDayBoundsUtc(addDaysPHT(end, 1)).gteUtc } : {}),
  }
}

/** Query string for a range change: keeps sa_id, from, to and store_id exactly as they were (a duty-window bound carries
 *  microseconds that must not be reformatted), replaces start/end. `range: null` drops them (Clear all: back to the baseline). */
export function inspectionRangeQuery(filters: InspectionListFilters, range: { start: string; end: string } | null): string {
  const qs = new URLSearchParams()
  for (const key of ['sa_id', 'from', 'to', 'store_id'] as const) {
    const v = filters[key]
    if (typeof v === 'string' && v !== '') qs.set(key, v)
  }
  if (range) {
    qs.set('start', range.start)
    qs.set('end', range.end)
  }
  return qs.toString()
}

/** The href for `pathname` with that query (no trailing '?' when there is none). */
export function inspectionRangeHref(pathname: string, filters: InspectionListFilters, range: { start: string; end: string } | null): string {
  const q = inspectionRangeQuery(filters, range)
  return q ? `${pathname}?${q}` : pathname
}

/** What the range is called in the panels' headings: "all dates", "since Oct 5, 2026", "until Oct 5, 2026", "last 14d" (it ends
 *  today), "today" (that range is one day) or "selected period" (it ends on another day). Replaces "last Nd" for ranges that are not one.
 *  N is the day count the period chips use (diffDaysPHT), so the default range reads "last 14d" like its highlighted chip. */
export function describeInspectionRange(start: string, end: string, today: string): string {
  if (!start && !end) return 'all dates'
  if (start && !end) return `since ${formatShortDatePHT(start, { year: true })}`
  if (!start && end) return `until ${formatShortDatePHT(end, { year: true })}`
  if (end === today) {
    if (start === inspectionLookbackStart(today)) return 'last 12 months'
    const days = diffDaysPHT(start, end)
    // One day (start = end = today) has no count the chips would show: "last 0d" reads wrong, so name the day.
    return days <= 0 ? 'today' : `last ${days}d`
  }
  return 'selected period'
}

// ---------------------------------------------------------------------------------------------------------------------
// SA roster and SA select
// ---------------------------------------------------------------------------------------------------------------------

export const UNKNOWN_SA_NAME = 'Unknown SA'

type RosterRow = { sa_id: string | null; security_assistants?: { full_name?: string | null } | null }

/** The SAs SA Activity and the SA select show: `employees` (the pages drop resigned and admin-linked people) plus every sa_id in the
 *  loaded rows, named from the row's own SA join ("Unknown SA" without one). Without this a report by a since-resigned SA would be in
 *  the list and CSV but absent from SA Activity. Order: `employees` first, then the extra SAs by name. */
export function mergeSaRoster(
  employees: { id: string; full_name: string }[],
  rows: RosterRow[],
): { id: string; full_name: string }[] {
  const known = new Set(employees.map((e) => e.id))
  const extra = new Map<string, string>()
  for (const r of rows) {
    if (!r.sa_id || known.has(r.sa_id)) continue
    const name = r.security_assistants?.full_name?.trim()
    if (!extra.has(r.sa_id) || (name && extra.get(r.sa_id) === UNKNOWN_SA_NAME)) extra.set(r.sa_id, name || UNKNOWN_SA_NAME)
  }
  const added = [...extra].map(([id, full_name]) => ({ id, full_name })).sort((a, b) => a.full_name.localeCompare(b.full_name))
  return [...employees, ...added]
}

export const NO_REPORTS_IN_PERIOD = '(no reports in this period)'

/** The SA select's options. A selected SA who is not in the roster any more (a range change left them with no rows) stays as an
 *  option, so the active filter is never invisible; `rememberedName` is the name captured when they were picked. */
export function saSelectOptions(
  roster: { id: string; full_name: string }[],
  selectedId: string,
  rememberedName?: string,
): { id: string; label: string }[] {
  const options = roster.map((e) => ({ id: e.id, label: e.full_name }))
  if (selectedId && !roster.some((e) => e.id === selectedId)) {
    options.push({ id: selectedId, label: `${rememberedName || UNKNOWN_SA_NAME} ${NO_REPORTS_IN_PERIOD}` })
  }
  return options
}

/** The SA Activity row for reports whose sa_id is null (the column allows it). Shown only when the loaded rows hold one, so the
 *  panel's totals equal the list. */
export const NO_SA_RECORDED = 'No SA recorded'

/** Key of that row. Not a UUID, so it can never collide with a real SA id. */
export const NO_SA_ID = '__no_sa__'

/** The SA Activity key of a report: its sa_id, or NO_SA_ID when it has none. */
export function saActivityKey(saId: string | null | undefined): string {
  return saId || NO_SA_ID
}

// ---------------------------------------------------------------------------------------------------------------------
// Overdue stores (the Overdue Stores card and SA Activity's Overdue column share this)
// ---------------------------------------------------------------------------------------------------------------------

/** The stores with no report in `rows`. `scopedStoreIds` is the base set (the Store select, else every store of the page);
 *  `assignedStoreIds` is the selected SA's assignments, or undefined when no SA is selected: the base set is then narrowed to them
 *  (an SA with no assignments has no eligible store, so nothing can be overdue). `rows` is the row scope the figure is read over
 *  (range + Store + SA + search). Result order follows `scopedStoreIds`. */
export function overdueStoreIds({ scopedStoreIds, assignedStoreIds, rows }: {
  scopedStoreIds: Iterable<string>
  assignedStoreIds?: Iterable<string>
  rows: { store_id: string | null }[]
}): string[] {
  const assigned = assignedStoreIds ? new Set(assignedStoreIds) : null
  const visited = new Set<string>()
  for (const r of rows) if (r.store_id) visited.add(r.store_id)
  const out: string[] = []
  for (const id of new Set(scopedStoreIds)) {
    if (assigned && !assigned.has(id)) continue
    if (!visited.has(id)) out.push(id)
  }
  return out
}
