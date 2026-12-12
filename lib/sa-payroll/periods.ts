// lib/sa-payroll/periods.ts
// SA (B2) payroll period helpers. SA periods are SEEDED payroll_periods rows
// only (invariant #14: computePeriodForBatch(2, …) throws) — identified by a
// bi-monthly start day (01/16), deduped across batches sharing the window.
// Pure filters + thin Supabase readers, mirroring lib/sa-payroll/settings.ts.

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type SaPeriod = {
  id: string
  period_code: string
  start_date: string
  end_date: string
  /** `payroll_batches.batch_number` — only needed to resolve the twin windows
   *  below; optional so hand-built fixtures don't have to carry it. */
  batch_number?: number | null
}

/**
 * The SA payroll batch. Invariant #14 in CLAUDE.md calls it "B2 (SA)", and every
 * `sa_payroll_dmcs` row in production points at a batch-2 `payroll_periods` row.
 * That matters because each SA window exists TWICE — once under batch 1 and once
 * under batch 2, same dates, same period_code — so the dedupe below has to pick
 * the batch-2 twin or every lookup keyed on the surviving id misses the data.
 */
export const SA_BATCH_NUMBER = 2

/**
 * Order rows newest-window-first, with the SA batch's twin ahead of its
 * duplicate, then by id. Pure.
 *
 * `filterSaPeriods` keeps the FIRST row per window, so this ordering is what
 * decides which twin id represents "the 1526 period" app-wide. An `id`-only
 * tiebreak would be deterministic but arbitrary — and for 1526 it happens to
 * pick the batch-1 twin, which has zero DMC rows attached: the SA payroll page
 * would then show every submitted period as an empty draft.
 */
export function preferSaBatch(rows: SaPeriod[]): SaPeriod[] {
  const batchRank = (r: SaPeriod) => (r.batch_number === SA_BATCH_NUMBER ? 0 : 1)
  return [...rows].sort((a, b) => {
    if (a.start_date !== b.start_date) return a.start_date < b.start_date ? 1 : -1
    if (batchRank(a) !== batchRank(b)) return batchRank(a) - batchRank(b)
    return a.id < b.id ? -1 : 1
  })
}

/** True for an SA (bi-monthly) period start: the DAY of month is 01 or 16. Pure. The one test for "is this an SA
 *  period" — every filter that picks SA windows out of `payroll_periods` uses it, so they cannot drift. */
export function isBiMonthlyStart(startDate: string): boolean {
  const day = startDate.slice(8, 10)
  return day === '01' || day === '16'
}

/** The identity of an SA window: `start|end`. Batch twins share it (same dates, different id). Pure.
 *  (Not `obligations.ts` `windowKey`, which also keys on the SA.) */
export function saPeriodWindowKey(p: { start_date: string; end_date: string }): string {
  return `${p.start_date}|${p.end_date}`
}

/**
 * Keep only bi-monthly (SA) periods; dedupe identical start|end windows. Pure.
 *
 * ⚠️ THE DEDUPE IS LOAD-BEARING AND ORDER-SENSITIVE. Every SA window exists
 * TWICE in `payroll_periods` — once per batch — with identical start/end dates
 * and identical `period_code`, differing only by `id`. This keeps whichever twin
 * the caller passed FIRST, so the caller's ordering decides which id survives.
 * `readSaPeriods` therefore appends an `id` tiebreak: without one, PostgREST is
 * free to return the twins in either order and two callers (or the same caller
 * twice) can disagree about which id represents "the 1526 period".
 *
 * Anything keyed on the surviving id — a `?period=` deep link, a stored cursor —
 * must not assume the OTHER twin is unreachable. Anything matching DMC rows to
 * periods should key on the WINDOW instead (see lib/sa-payroll/obligations.ts),
 * because the DMC rows in production all point at one batch's twins.
 */
export function filterSaPeriods(rows: SaPeriod[]): SaPeriod[] {
  const seen = new Set<string>()
  return rows.filter((p) => {
    if (!isBiMonthlyStart(p.start_date)) return false
    const key = saPeriodWindowKey(p)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The period covering `today` (PHT date string), or null. Pure. */
export function currentSaPeriod(periods: SaPeriod[], today: string): SaPeriod | null {
  return periods.find((p) => p.start_date <= today && today <= p.end_date) ?? null
}

/**
 * The most recently ENDED period whose end_date falls within the last
 * `lookbackDays` days (exclusive of today). Catch-up window so a cron outage
 * on close day doesn't permanently skip a digest. Pure.
 */
export function saPeriodEndingWithin(
  periods: SaPeriod[],
  today: string,
  lookbackDays: number,
): SaPeriod | null {
  const floor = addDaysPHT(today, -lookbackDays)
  const ended = periods
    .filter((p) => p.end_date < today && p.end_date >= floor)
    .sort((a, b) => (a.end_date < b.end_date ? 1 : -1))
  return ended[0] ?? null
}

/**
 * Fetch + filter all SA periods, newest first; `{ ok:false }` on ANY read error (a failed read is unknown, never
 * an empty period list). Shared with the PR 4a corrections code.
 *
 * PAGED through `fetchAllRows` (unique `id` order appended on every page): `payroll_periods` holds every batch
 * and year, so an unpaged read silently truncates at PostgREST's 1,000-row ceiling and a current window or its
 * batch-2 twin would vanish. `preferSaBatch` / `filterSaPeriods` run only AFTER every page is in.
 */
export async function readSaPeriods(
  supabase: SupabaseClient,
): Promise<{ ok: true; periods: SaPeriod[] } | { ok: false }> {
  // The ordering is applied in JS (preferSaBatch) rather than in the query,
  // because the tiebreak depends on the EMBEDDED batch_number and PostgREST
  // cannot ORDER a parent by a to-one embedded column — `order=payroll_batches.
  // batch_number` silently no-ops. Without a deterministic order the dedupe in
  // filterSaPeriods keeps an arbitrary twin, and which id represents a given
  // window changes between calls.
  let data: Array<SaPeriod & { payroll_batches: { batch_number: number | null } | null }>
  try {
    data = await fetchAllRows<SaPeriod & { payroll_batches: { batch_number: number | null } | null }>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (supabase as any)
        .from('payroll_periods')
        .select('id, period_code, start_date, end_date, payroll_batches(batch_number)'))
  } catch (error) {
    console.error('[sa-payroll] SA periods read failed', error)
    return { ok: false }
  }
  const rows: SaPeriod[] = data.map((r) => ({
    id: r.id,
    period_code: r.period_code,
    start_date: r.start_date,
    end_date: r.end_date,
    batch_number: r.payroll_batches?.batch_number ?? null,
  }))
  return { ok: true, periods: filterSaPeriods(preferSaBatch(rows)) }
}

/** Best-effort reader: `[]` when the read failed. Its one production caller is queue-annotations (pill hrefs, which fall back
 *  to the row's own period id); everything that decides, sends or shows a status uses `readSaPeriods`. */
export async function loadSaPeriods(supabase: SupabaseClient): Promise<SaPeriod[]> {
  const r = await readSaPeriods(supabase)
  return r.ok ? r.periods : []
}

/**
 * The period covering `today` (PHT date string); `{ ok:true, period:null }` when
 * the read succeeded and no window covers today (a real "none"); `{ ok:false }` when the periods could not be read.
 * Callers must not treat `ok:false` as "no period".
 */
export async function readCurrentSaPeriod(
  supabase: SupabaseClient,
  today: string,
): Promise<{ ok: true; period: SaPeriod | null } | { ok: false }> {
  const r = await readSaPeriods(supabase)
  return r.ok ? { ok: true, period: currentSaPeriod(r.periods, today) } : { ok: false }
}
