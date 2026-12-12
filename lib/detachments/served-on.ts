// lib/detachments/served-on.ts
//
// "Was this store served on date D?" in TypeScript: the twin of public.detachment_served_on (migration
// 20261121100000_historical_served_stores.sql). One rule, two implementations, one shared case table
// (lib/detachments/__tests__/served-on-parity.json, asserted against SQL in
// supabase/tests/historical_served_stores.test.sql and against this file in __tests__/served-on.test.ts).
//
//   active status (operational / single_post)  -> served on every date (today's behaviour, unchanged)
//   terminated                                 -> end_date is set, D <= end_date (the inclusive last day served) and D is
//                                                 outside every detachment_closures interval (the genuine closed periods
//                                                 of a reopened store)
//   terminated with no end_date (legacy)       -> never served: it is not placed in time
//
// All dates are PHT calendar dates as YYYY-MM-DD strings; they compare correctly as strings. Never pass a Date or an
// instant here.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'

export type ServedDetachment = {
  id: string
  status: string
  end_date: string | null
}

/** One row of detachment_closures: the days a reopened store was genuinely closed (inclusive on both ends). */
export type ClosedPeriod = {
  detachment_id: string
  closed_from: string
  closed_to: string
}

const ACTIVE_STATUSES = ['operational', 'single_post'] as const
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function assertDate(value: string, label: string): void {
  // Shape plus calendar validity (2026-02-30 rolls over under addDaysPHT and so fails the round trip), so the value is safe inside a
  // PostgREST filter string.
  if (!DATE_RE.test(value) || addDaysPHT(value, 0) !== value) throw new Error(`${label} must be a real YYYY-MM-DD date`)
}

function inClosure(id: string, date: string, closures: readonly ClosedPeriod[]): boolean {
  return closures.some((c) => c.detachment_id === id && date >= c.closed_from && date <= c.closed_to)
}

/** Twin of public.detachment_served_on(id, status, end_date, date). `closures` may hold other stores' rows. */
export function isServedOn(d: ServedDetachment, date: string, closures: readonly ClosedPeriod[]): boolean {
  if ((ACTIVE_STATUSES as readonly string[]).includes(d.status)) return true
  if (d.status !== 'terminated') return false
  if (!d.end_date || date > d.end_date) return false
  return !inClosure(d.id, date, closures)
}

/**
 * Is the store served on at least one day of [periodStart, periodEnd] (inclusive)? A period report (the DMC DTR, the 93-day raw export)
 * shows a store whose last day falls inside the period. Pure; no cap on the window: it walks the store's closure intervals in order and
 * stops at the first day none of them covers.
 */
export function isServedInPeriod(
  d: ServedDetachment,
  closures: readonly ClosedPeriod[],
  periodStart: string,
  periodEnd: string,
): boolean {
  if ((ACTIVE_STATUSES as readonly string[]).includes(d.status)) return true
  if (d.status !== 'terminated' || !d.end_date || periodStart > d.end_date) return false
  const last = periodEnd < d.end_date ? periodEnd : d.end_date
  const mine = closures.filter((c) => c.detachment_id === d.id).sort((x, y) => (x.closed_from < y.closed_from ? -1 : x.closed_from > y.closed_from ? 1 : 0))
  // `day` is the earliest day not yet known to be closed; a closure that starts after it leaves it served.
  let day = periodStart
  for (const c of mine) {
    if (day > last) break
    if (c.closed_to < day) continue
    if (c.closed_from > day) break
    day = addDaysPHT(c.closed_to, 1)
  }
  return day <= last
}

/**
 * Coarse PostgREST filter for "possibly served on `date`": every active store, plus terminated stores whose last day is on or after
 * the date. Apply with `.or(servedOrFilter(date))`, then post-filter exactly with isServedOn + loadClosedPeriods (closure intervals
 * are not expressible here). The date is validated, so a caller-supplied string cannot inject a filter clause.
 */
export function servedOrFilter(date: string): string {
  assertDate(date, 'servedOrFilter date')
  return `status.in.(${ACTIVE_STATUSES.join(',')}),and(status.eq.terminated,end_date.gte.${date})`
}

/**
 * Read the closed periods of the given stores (the terminated candidates only; active stores never consult them). Chunked ids, paged,
 * and any read error is thrown: a silently short list would show a store on days it was closed.
 */
export async function loadClosedPeriods(sb: SupabaseClient, ids: string[]): Promise<ClosedPeriod[]> {
  const unique = Array.from(new Set(ids))
  if (unique.length === 0) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = sb as any
  return selectAllInChunks<ClosedPeriod>(unique, (chunk) =>
    db.from('detachment_closures').select('id, detachment_id, closed_from, closed_to').in('detachment_id', chunk),
  )
}

/**
 * The refusal an SA / admin (never a guard) gets when a sound-off write targets a closed store on a day it was not served. The guard text
 * says "ask your admin to reassign you", which means nothing to an SA; this one says what they CAN do. `endDate` is the store's last
 * served day (null = a legacy close with no date, which is not placed in time).
 */
export function closedStoreRefusalForSa(endDate: string | null): string {
  if (!endDate) return 'This store is closed and cannot receive sound-offs for that day.'
  return `This store closed on ${formatShortDatePHT(endDate, { year: true })}. You can only file for days up to then.`
}
