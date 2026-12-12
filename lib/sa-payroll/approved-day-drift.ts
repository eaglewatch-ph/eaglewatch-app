// lib/sa-payroll/approved-day-drift.ts
//
// Day-level post-approval drift: the part of the approved-payroll check that the ledger fingerprint cannot see. approved-drift.ts compares the LEDGER
// fingerprint, so a finding, rating or visit edited after approval that moves no hours is invisible there. This file re-hashes every day the APPROVER
// ticked with exactly the inputs the approve gate hashed (fingerprintDay over the strict ledger summary + the day's visits) and reports the days whose
// hash differs: "changed after approval". It also closes the race spec 2.1a accepts (an edit between the approve-time day check and the approving UPDATE).
//
// Pure judge + batched loaders; scanApprovedDrift (approved-drift.ts) wires them to the ledger half.
//
//   * Only the approver's own ticks count (`reviewed_by === reviewer_id`); another admin's ticks never do. The approver is NEVER inferred from the tick
//     rows: `reviewer_id` is NULL when the approver's account was deleted (FK ON DELETE SET NULL), and that DMC is `unverifiable` (approver_removed).
//     Ticks that exist but none by the approver is `unverifiable` too (no_approver_ticks). No tick rows at all = approved before the day rule = `legacy`.
//   * A tick of an older DAY_FINGERPRINT_VERSION is skipped (a legacy day, never drift); a ticked day outside the period is ignored. Nothing left = legacy.
//
// COST: ticks = ONE full paged read (selectAllInChunks, stable order) over <= roster x 13 DMC ids; visits = ONE fetchDayRows (7 paged reads) per SA that has
// day-checkable DMCs, over the union of that SA's DMC windows, at most DAY_LOAD_CONCURRENCY SAs at a time, each DMC then clipped to its own period
// (clipDayRowsToPeriod) so the input is byte-identical to the gate's. Nothing approved under the day rule = only the tick read; nothing approved = zero
// reads. The caller runs inside the card's timeout; a timeout is `unavailable`, never "no drift". A failed read of any kind is UNKNOWN: the whole scan
// is unavailable.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { LedgerSummary } from './duty-ledger'
import { DAY_FINGERPRINT_VERSION, fingerprintDay, type DayVisit } from './day-fingerprint'
import { fetchDayRows, type DayFetchBounds, type DayRows } from './day-data'
import { saFetchBounds } from './fetch-window'

/** One `sa_payroll_day_reviews` row, as read (snake_case). */
export type DayTickRow = {
  dmc_id: string
  work_date: string
  reviewed_by: string
  day_fingerprint: string
  day_fingerprint_version: number
}

export type DayUnverifiableReason = 'approver_removed' | 'no_approver_ticks'

type Period = { periodStart: string; periodEnd: string }

export type TickClass =
  | { kind: 'legacy' }
  | { kind: 'unverifiable'; reason: DayUnverifiableReason }
  | { kind: 'check'; ticks: DayTickRow[] }

/** Which of a DMC's tick rows can be judged. `reviewerId` is the approver (`sa_payroll_dmcs.reviewer_id`); NULL = the account was removed. */
export function classifyApproverTicks(a: Period & { reviewerId: string | null; ticks: DayTickRow[] }): TickClass {
  if (a.ticks.length === 0) return { kind: 'legacy' }
  if (a.reviewerId === null) return { kind: 'unverifiable', reason: 'approver_removed' }
  const mine = a.ticks.filter((t) => t.reviewed_by === a.reviewerId)
  if (mine.length === 0) return { kind: 'unverifiable', reason: 'no_approver_ticks' }
  const kept = mine.filter((t) => Number(t.day_fingerprint_version) === DAY_FINGERPRINT_VERSION && t.work_date >= a.periodStart && t.work_date <= a.periodEnd)
  return kept.length === 0 ? { kind: 'legacy' } : { kind: 'check', ticks: kept }
}

/** The kept ticks whose day no longer hashes to what the approver ticked, ascending. */
export function changedDaysOf(ticks: DayTickRow[], summary: LedgerSummary, byDay: Map<string, DayVisit[]>): string[] {
  return ticks
    .filter((t) => fingerprintDay(summary, byDay.get(t.work_date) ?? [], t.work_date) !== t.day_fingerprint)
    .map((t) => t.work_date)
    .sort()
}

export type DayVerdict =
  | { kind: 'ok' }
  | { kind: 'changed'; days: string[] }
  | { kind: 'legacy' }
  | { kind: 'unverifiable'; reason: DayUnverifiableReason }

export function judgeDayDrift(a: Period & { reviewerId: string | null; ticks: DayTickRow[]; summary: LedgerSummary; byDay: Map<string, DayVisit[]> }): DayVerdict {
  const c = classifyApproverTicks(a)
  if (c.kind !== 'check') return c
  const days = changedDaysOf(c.ticks, a.summary, a.byDay)
  return days.length === 0 ? { kind: 'ok' } : { kind: 'changed', days }
}

/** The union of several periods' fetch windows (min start, max end): ONE read covers every DMC of an SA. */
export function dayFetchBoundsFor(periods: Period[]): DayFetchBounds {
  const bs = periods.map((p) => saFetchBounds(p.periodStart, p.periodEnd))
  const lo = bs.reduce((m, b) => (b.startMs < m.startMs ? b : m))
  const hi = bs.reduce((m, b) => (b.endMs > m.endMs ? b : m))
  return { fetchStartDate: lo.fetchStartDate, startIso: lo.startIso, fetchEndDate: hi.fetchEndDate, endIso: hi.endIso }
}

/** Every tick row of the given DMCs, per DMC (every id present; [] when none). Throws on ANY failed page: an unreadable table is never "no ticks". */
export async function loadApprovedDayTicks(admin: SupabaseClient, dmcIds: string[]): Promise<Map<string, DayTickRow[]>> {
  const out = new Map<string, DayTickRow[]>(dmcIds.map((id) => [id, []]))
  if (dmcIds.length === 0) return out
  // A chunk of < 100 ids can still hold > 1000 rows: page every chunk, in the table's unique (dmc_id, work_date, reviewed_by) order so offset paging is stable.
  const rows = await selectAllInChunks<DayTickRow>(
    dmcIds,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (admin as any).from('sa_payroll_day_reviews')
      .select('dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version')
      .in('dmc_id', chunk),
    { tiebreak: ['dmc_id', 'work_date', 'reviewed_by'] },
  )
  for (const r of rows) out.get(r.dmc_id)?.push(r)
  return out
}

export const DAY_LOAD_CONCURRENCY = 4

/** ONE fetchDayRows per SA over its (union) bounds, at most `concurrency` at a time. Any failure or throw is { ok: false } (never a partial map). */
export async function loadDayRowsBySa(
  admin: SupabaseClient,
  boundsBySa: Map<string, DayFetchBounds>,
  fetchRows: typeof fetchDayRows = fetchDayRows,
  concurrency: number = DAY_LOAD_CONCURRENCY,
): Promise<{ ok: true; rowsBySa: Map<string, DayRows> } | { ok: false }> {
  const queue = [...boundsBySa]
  const rowsBySa = new Map<string, DayRows>()
  let failed = false
  const worker = async () => {
    for (let next = queue.shift(); next && !failed; next = queue.shift()) {
      const [saId, bounds] = next
      try {
        const r = await fetchRows(admin, saId, bounds)
        if (!r.ok) { failed = true; return }
        rowsBySa.set(saId, r.rows)
      } catch (e) {
        console.error('[sa-payroll] approved day-drift visit load failed', e)
        failed = true
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
  return failed ? { ok: false } : { ok: true, rowsBySa }
}
