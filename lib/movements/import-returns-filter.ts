// lib/movements/import-returns-filter.ts
//
// [X2] "The returns the roster import filed", as a Guard Movement queue filter. The Daily Report's import popover links
// here: `?source=roster-import-returns&created_from=<ISO>&created_to=<ISO>[&run_day=<YYYY-MM-DD>]`, where the two instants
// are the run's span (`deployment_stat_import_state.run_span_start/end`): system-actor, import-prefixed AO / borrowed rows
// whose `created_at` lies inside it. `run_day` only NAMES the run on the chip (the popover's "the 28 Oct import"): a span
// can start on an earlier day when the run adopted an unfinished run, so the span's first day is not always the run's day.
// It never narrows the rows. Pure and client-safe; the queue's filter module applies it (queue-filter.ts), so
// "select all matching" and the CSV export honour it exactly as the page does.

import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { phtDateOf } from '@/lib/datetime/pht'

/** The queue's `source` param value that switches the filter on. */
export const GM_SOURCE_IMPORT_RETURNS = 'roster-import-returns'

/** The URL params the filter owns (the chip's remove link drops exactly these). */
export const GM_IMPORT_RETURNS_PARAMS = ['source', 'created_from', 'created_to', 'run_day'] as const

/** The Guard Movement queue. */
export const GM_QUEUE_PATH = '/dashboard/admin/deployment/guard-movement'

/** The run's span: ISO instants, `from` <= `to`. `runDay` ('YYYY-MM-DD') is the day of the run the span belongs to; it
 *  names the run on the chip and plays no part in selecting rows. Absent for a link that spans several runs. */
export type GmImportReturns = { from: string; to: string; runDay?: string }

// An offset-bearing ISO instant, as PostgREST prints timestamptz ('…Z', '…+00:00', optional fraction). A bare local time
// ('2026-10-28T03:00:00') is refused: it would silently mean the server's zone.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/

function isInstant(s: unknown): s is string {
  return typeof s === 'string' && ISO_INSTANT.test(s) && Number.isFinite(Date.parse(s))
}

/** A real calendar date spelled exactly YYYY-MM-DD ('2026-02-30' is refused, not rolled over to March). */
function isCalendarDay(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const t = Date.parse(`${s}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(s)
}

/** The filter when `source`, `created_from` and `created_to` are all valid (right source, real instants, from <= to) and
 *  `run_day`, if present, is a real YYYY-MM-DD date; undefined otherwise, so a bad link shows the ordinary queue instead
 *  of an empty or wrong list. A link without `run_day` parses to a filter without a `runDay` key. */
export function parseImportReturns(sp: {
  source?: unknown
  created_from?: unknown
  created_to?: unknown
  run_day?: unknown
}): GmImportReturns | undefined {
  if (sp.source !== GM_SOURCE_IMPORT_RETURNS) return undefined
  const { created_from: from, created_to: to, run_day: runDay } = sp
  if (!isInstant(from) || !isInstant(to)) return undefined
  if (Date.parse(from) > Date.parse(to)) return undefined
  if (runDay === undefined) return { from, to }
  if (!isCalendarDay(runDay)) return undefined
  return { from, to, runDay }
}

/** Queue URL listing the returns a run filed (the popover's "View the returns it filed →" target). `runDay` rides along
 *  when the link is for one run, so the chip names the run the popover named. */
export function importReturnsHref(span: GmImportReturns): string {
  return (
    `${GM_QUEUE_PATH}?source=${GM_SOURCE_IMPORT_RETURNS}` +
    `&created_from=${encodeURIComponent(span.from)}&created_to=${encodeURIComponent(span.to)}` +
    (span.runDay ? `&run_day=${encodeURIComponent(span.runDay)}` : '')
  )
}

/** The chip's text. With a run day: "Returns filed by the 28 Oct import" (the run the popover named, even when its span
 *  starts earlier because it adopted an unfinished run). Without one: the same line when the span sits inside one PHT
 *  day, "Returns filed by the roster imports of 7 Oct – 28 Oct" when it reaches across several (the combined link). */
export function importReturnsChipLabel(span: GmImportReturns): string {
  // A 'YYYY-MM-DD' key is anchored at noon UTC (the repo's PHT date invariant), like formatDayMonth in import-explain.ts,
  // which this module cannot import (it imports this one).
  if (span.runDay) return `Returns filed by the ${dayMonthPht(`${span.runDay}T12:00:00Z`) ?? span.runDay} import`
  const fromDay = dayMonthPht(span.from)
  const toDay = dayMonthPht(span.to)
  if (!fromDay || !toDay) return 'Returns filed by the roster import'
  if (phtDateOf(span.from) === phtDateOf(span.to)) return `Returns filed by the ${fromDay} import`
  return `Returns filed by the roster imports of ${fromDay} – ${toDay}`
}

/** The current queue URL minus the filter's params (the chip's "remove" link). `view=none` keeps a bare result from
 *  re-applying the saved default view on a link the admin just cleared. */
export function withoutImportReturnsHref(sp: Record<string, string | string[] | undefined>): string {
  const next = new URLSearchParams()
  for (const [k, v] of Object.entries(sp)) {
    if ((GM_IMPORT_RETURNS_PARAMS as readonly string[]).includes(k) || v === undefined) continue
    for (const one of Array.isArray(v) ? v : [v]) next.append(k, one)
  }
  if (next.size === 0) next.set('view', 'none')
  return `${GM_QUEUE_PATH}?${next.toString()}`
}
