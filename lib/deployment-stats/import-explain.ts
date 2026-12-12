// lib/deployment-stats/import-explain.ts
//
// Plain-English "where does this ≈ come from" for the Daily Report (design
// 2026-10-30, Display rules). Pure and client-safe: it turns a cell's exact/estimated
// split plus the weekly-import state of the days it covers into the popover text and
// the links to that import's movements. Nothing here reads the clock — every date
// is a 'YYYY-MM-DD' key handed in by the server.
//
// Why a separate module: the same sentence will be wanted by the chart tooltips and
// the KPI tiles (later PRs), and a vitest on the wording is cheaper than a render.

import { formatStatValue } from './format'
import { round4 } from './shape'
import type { ImportStateRow } from './types'
import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { importReturnsHref } from '@/lib/movements/import-returns-filter'

/** One weekly roster import, as the popover describes it. */
export type ImportRunNote = {
  /** PHT date of the run — the day its changes were recorded. With several runs under one window, the LATEST of them. */
  runDay: string
  /** The window's END day: the day the sheet covers through. A window is identified by this (`importRunKey`), never by
   *  `runDay` alone. Absent on an old schema or before the day was recomputed ⇒ the window ends on `runDay`. */
  windowEnd?: string
  /** The earliest run day under the window (runs are `firstRunDay … runDay`); absent ⇒ `runDay`. */
  firstRunDay?: string
  /** First day of the window its changes were spread over (null when unknown). */
  windowStart: string | null
  /** Status-change movements the run filed (its spread batch size). */
  events: number | null
  /** Returns to duty the run recorded. */
  returns: number | null
  /** [X2] The window of the returns the run FILED (ISO instants); absent when unknown (old schema, nothing filed). */
  spanStart?: string
  spanEnd?: string
}

/** The identity of an import window: its end day, else (old schema) its run day. Two runs on one run day with different
 *  ends are two windows; several run days under one end are one. */
export function importRunKey(r: Pick<ImportRunNote, 'runDay' | 'windowEnd'>): string {
  return r.windowEnd ?? r.runDay
}

/** Oldest-window-first order: by window key, then by run day. */
export function compareImportRuns(a: ImportRunNote, b: ImportRunNote): number {
  return importRunKey(a).localeCompare(importRunKey(b)) || a.runDay.localeCompare(b.runDay)
}

function firstDay(r: ImportRunNote): string {
  return r.firstRunDay ?? r.runDay
}

/** One run day, one window ending on it: the case before windows could end earlier than the run (wording unchanged). */
function isPlain(r: ImportRunNote): boolean {
  return (r.windowEnd === undefined || r.windowEnd === r.runDay) && firstDay(r) === r.runDay
}

/** Beyond this many imports the sentence names the count and the first/last, not each one. */
export const MAX_NAMED_RUNS = 3

/** The Guard Movement queue, where the movements an import filed can be read. */
const MOVEMENTS_BASE = '/dashboard/admin/deployment/guard-movement'

/**
 * "28 Oct" for a 'YYYY-MM-DD' key. `dayMonthPht` formats an INSTANT, so the key is
 * anchored at noon UTC (20:00 PHT, the same calendar day) per the PHT date invariant.
 */
export function formatDayMonth(ymd: string): string {
  return dayMonthPht(`${ymd}T12:00:00Z`) ?? ymd
}

/** "15–28 Oct" within a month, "28 Sep – 5 Oct" across months, "28 Oct" for one day. */
export function formatDayRange(from: string, to: string): string {
  if (from === to) return formatDayMonth(from)
  const [fy, fm, fd] = from.split('-')
  const [ty, tm] = to.split('-')
  const toText = formatDayMonth(to)
  if (fy === ty && fm === tm) return `${Number(fd)}–${toText}`
  return `${formatDayMonth(from)} – ${toText}`
}

/** "21 and 28 Oct", "14, 21 and 28 Oct"; across months each date keeps its month. */
function formatRunDays(days: string[]): string {
  const sameMonth = days.every((d) => d.slice(0, 7) === days[0].slice(0, 7))
  const texts = sameMonth ? days.map((d) => String(Number(d.slice(8, 10)))) : days.map(formatDayMonth)
  const last = texts.length - 1
  const joined = texts.length === 1 ? texts[0] : `${texts.slice(0, last).join(', ')} and ${texts[last]}`
  return sameMonth ? `${joined} ${formatDayMonth(days[0]).split(' ')[1]}` : joined
}

/**
 * The imports behind a span of days, oldest first: the distinct WINDOWS (`window_end`, else `run_day`
 * on an old schema) of the state rows inside [from, to]. State rows with a `run_day` are exactly the days
 * that fall inside an import's spread window; awaiting days, days before the first
 * import and days with no state row carry none.
 */
export function importRunsForSpan(
  importState: ImportStateRow[] | undefined,
  span: { from: string; to: string },
): ImportRunNote[] {
  const byRun = new Map<string, ImportRunNote>()
  for (const s of importState ?? []) {
    if (s.day < span.from || s.day > span.to) continue
    if (s.awaiting || s.run_day === null) continue
    const key = s.window_end ?? s.run_day
    const known = byRun.get(key)
    if (!known) {
      byRun.set(key, {
        runDay: s.run_day,
        ...(s.window_end ? { windowEnd: s.window_end } : {}),
        ...(s.first_run_day ? { firstRunDay: s.first_run_day } : {}),
        windowStart: s.window_start,
        events: s.batch_events,
        returns: s.batch_returns,
        ...(s.run_span_start && s.run_span_end ? { spanStart: s.run_span_start, spanEnd: s.run_span_end } : {}),
      })
    } else {
      // Rows of one run agree; fill any gap a partially-written row left.
      known.windowStart ??= s.window_start
      if (known.windowEnd === undefined && s.window_end) known.windowEnd = s.window_end
      if (known.firstRunDay === undefined && s.first_run_day) known.firstRunDay = s.first_run_day
      known.events ??= s.batch_events
      known.returns ??= s.batch_returns
      if (known.spanStart === undefined && s.run_span_start && s.run_span_end) {
        known.spanStart = s.run_span_start
        known.spanEnd = s.run_span_end
      }
    }
  }
  return [...byRun.values()].sort(compareImportRuns)
}

/**
 * Guard Movement queue narrowed to what an import filed. The import files its
 * movements as acknowledged with `reviewed_at` = the run, so the queue's own
 * Acknowledged date filter (`from` / `to`, reviewed day, PHT) lands on them. There is
 * no import/submitter/notes filter on that page, so any other movement acknowledged
 * in the same days is listed too — the closest existing filter, not an exact one.
 */
export function importChangesHref(fromRunDay: string, toRunDay: string = fromRunDay): string {
  return `${MOVEMENTS_BASE}?from=${fromRunDay}&to=${toRunDay}`
}

export type ImportChangesLink = { href: string; label: string }

/** One link per named import; a single link over the whole span when there are many. */
export function importChangesLinks(runs: ImportRunNote[]): ImportChangesLink[] {
  if (runs.length === 0) return []
  if (runs.length === 1) {
    // The window's run days are `first … last`: the Acknowledged-date filter spans all of them.
    return [{ href: importChangesHref(firstDay(runs[0]), runs[0].runDay), label: "View that import's changes →" }]
  }
  if (runs.length <= MAX_NAMED_RUNS) {
    return runs.map((r) => ({
      href: importChangesHref(firstDay(r), r.runDay),
      label: `View the ${runLabel(r)} import's changes${coversSuffix(r)} →`,
    }))
  }
  return [{ href: importChangesHref(earliestRunDay(runs), latestRunDay(runs)), label: "View these imports' changes →" }]
}

/** "4 Nov", or "3–4 Nov" when the window's runs span several run days. */
function runLabel(r: ImportRunNote): string {
  return formatDayRange(firstDay(r), r.runDay)
}

/** " (covers through 3 Nov)" when the window ends before its run day (tells two windows of one run day apart). */
function coversSuffix(r: ImportRunNote): string {
  return r.windowEnd && r.windowEnd !== r.runDay ? ` (covers through ${formatDayMonth(r.windowEnd)})` : ''
}

function earliestRunDay(runs: ImportRunNote[]): string {
  return runs.reduce((m, r) => (firstDay(r) < m ? firstDay(r) : m), firstDay(runs[0]))
}

function latestRunDay(runs: ImportRunNote[]): string {
  return runs.reduce((m, r) => (r.runDay > m ? r.runDay : m), runs[0].runDay)
}

/**
 * [X2] "View the returns it filed →": one link per import whose filed-returns window is known (a run that filed
 * nothing, or a database without the span columns, gets none). Up to MAX_NAMED_RUNS imports are named; beyond that
 * one link spans them all. The wording carries no count on purpose: the run's recorded "returns" figure also counts
 * returns the import could not file (no detachment on the sheet row), so a number here could over-state the list.
 */
export function importReturnsLinks(runs: ImportRunNote[]): ImportChangesLink[] {
  const known = runs.filter(
    (r): r is ImportRunNote & { spanStart: string; spanEnd: string } => !!r.spanStart && !!r.spanEnd && r.returns !== 0,
  )
  if (known.length === 0) return []
  if (runs.length === 1) {
    const r = known[0]
    return [{ href: importReturnsHref({ from: r.spanStart, to: r.spanEnd, runDay: r.runDay }), label: 'View the returns it filed →' }]
  }
  if (runs.length <= MAX_NAMED_RUNS) {
    return known.map((r) => ({
      href: importReturnsHref({ from: r.spanStart, to: r.spanEnd, runDay: r.runDay }),
      label: `View the ${runLabel(r)} import's returns${coversSuffix(r)} →`,
    }))
  }
  const from = known.reduce((m, r) => (Date.parse(r.spanStart) < Date.parse(m) ? r.spanStart : m), known[0].spanStart)
  const to = known.reduce((m, r) => (Date.parse(r.spanEnd) > Date.parse(m) ? r.spanEnd : m), known[0].spanEnd)
  return [{ href: importReturnsHref({ from, to }), label: "View these imports' returns →" }]
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** "72 status changes and 41 returns to duty" — null when the run recorded neither count. */
function batchText(events: number | null, returns: number | null): string | null {
  const parts: string[] = []
  if (events !== null && events > 0) parts.push(plural(events, 'status change', 'status changes'))
  if (returns !== null && returns > 0) parts.push(plural(returns, 'return to duty', 'returns to duty'))
  return parts.length === 0 ? null : parts.join(' and ')
}

/** "the 28 Oct import (72 status changes over 15–28 Oct)" / "the imports of 21 and 28 Oct (31 and 72 status changes)". */
function runsPhrase(runs: ImportRunNote[]): string {
  if (runs.length === 1) {
    const r = runs[0]
    const batch = batchText(r.events, r.returns)
    // The window ends on the sheet's export day, which can be before the run day.
    const end = r.windowEnd ?? r.runDay
    const window = r.windowStart && r.windowStart <= end ? ` over ${formatDayRange(r.windowStart, end)}` : ''
    const detail = batch ? `${batch}${window}` : window.trim()
    if (isPlain(r)) return `the ${formatDayMonth(r.runDay)} import${detail ? ` (${detail})` : ''}`
    const when = `imported ${runLabel(r)}, covers through ${formatDayMonth(end)}`
    return `the import (${detail ? `${when}; ${detail}` : when})`
  }
  if (runs.length <= MAX_NAMED_RUNS) {
    const counts = runs.map((r) => r.events)
    const known = counts.every((c): c is number => c !== null && c > 0)
    const countText = known ? `${counts.join(' and ')} status changes` : ''
    if (runs.every(isPlain)) return `the imports of ${formatRunDays(runs.map((r) => r.runDay))}${countText ? ` (${countText})` : ''}`
    // Windows that end before their run day (or share a run day): name the run days and the ends separately.
    const runDays = [...new Set(runs.flatMap((r) => [firstDay(r), r.runDay]))].sort()
    const ends = [...new Set(runs.map((r) => r.windowEnd ?? r.runDay))].sort()
    const covers = `covering through ${formatRunDays(ends)}`
    return `the imports of ${formatRunDays(runDays)} (${countText ? `${covers}; ${countText}` : covers})`
  }
  return `${runs.length} imports between ${formatDayMonth(earliestRunDay(runs))} and ${formatDayMonth(latestRunDay(runs))}`
}

export type EstimateScope = 'cell' | 'total' | 'average'

export type EstimateExplanation = {
  /** The one-sentence breakdown shown at the top of the popover. */
  text: string
  /** The imports it names (also the source of the links). */
  runs: ImportRunNote[]
  links: ImportChangesLink[]
}

/**
 * Explain an estimated figure. `value` is the displayed number (signed on derived
 * rows) and `estimated` its import-estimated part, so `value − estimated` is the
 * exact part (T3 contract). With no import behind the span (state not loaded, old
 * schema) the sentence falls back to the generic meaning of ≈.
 */
export function explainEstimate(input: {
  value: number
  estimated: number
  runs: ImportRunNote[]
  scope?: EstimateScope
}): EstimateExplanation {
  const { value, estimated, runs, scope = 'cell' } = input
  const figure = formatStatValue(value, { hasEstimate: true })
  const lead =
    scope === 'total' ? `${figure} in total`
    : scope === 'average' ? `${figure} on average per day`
    : figure
  const links = [...importChangesLinks(runs), ...importReturnsLinks(runs)]

  if (runs.length === 0) {
    return {
      text: `${lead} includes an estimate: a status change the roster import found has no date of its own, so it is spread over the days since the previous import.`,
      runs,
      links,
    }
  }

  const exact = round4(value - estimated)
  const spread = round4(Math.abs(estimated))
  const from = runsPhrase(runs)

  // Cancelling estimates (an estimated 0.5 in minus an estimated 0.5 out) leave a net that is still ≈.
  if (spread === 0) {
    return {
      text: `${lead} = ${formatStatValue(exact, { style: 'report' })} filed; the estimated parts spread from ${from} cancel out.`,
      runs,
      links,
    }
  }

  const spreadText = `${formatStatValue(spread, { hasEstimate: true })} spread from ${from}`
  const sign = estimated < 0 ? '−' : '+'
  const text =
    exact === 0
      ? `${lead} = ${estimated < 0 ? '−' : ''}${spreadText}`
      : `${lead} = ${formatStatValue(exact, { style: 'report' })} filed ${sign} ${spreadText}`
  return { text, runs, links }
}

/** Column-header marker text: "awaiting import" for a day, "3 of 7 days awaiting" for a partial week/month. */
export function awaitingLabel(awaitingDays: number, totalDays: number): string {
  if (totalDays <= 1) return 'awaiting import'
  return `${awaitingDays} of ${totalDays} days awaiting`
}
