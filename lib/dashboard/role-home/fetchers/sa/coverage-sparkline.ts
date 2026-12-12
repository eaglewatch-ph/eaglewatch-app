// lib/dashboard/role-home/fetchers/sa/coverage-sparkline.ts
//
// 7-day aggregate coverage sparkline for the SA home.
//
// APPROACH (aggregate): one 7-point line = average coverage % across all scoped
// detachments per day. Per day: count guard_soundoffs with type='start' per
// detachment (= on-duty starters) divided by IDOF-authorised headcount
// (invariant #3: the IDOF ledger, or the saved ds_count/ns_count for an active store no permanent IDOF covers). Average the per-detachment %s for
// the day. Returns { date; pct }[] for 7 consecutive PHT days (oldest first).
//
// BOUND: capped to the detachments in scope (from ctx.detachmentIds already
// filtered by clientFilter). An SA covering 100+ detachments will issue 7 batched
// rounds, each chunked at 50 — acceptable because guard_soundoffs counts are
// aggregated in JS, not in separate SQL round-trips (one per-day query covers
// all detachments in the chunk). If this proves too slow for very large scopes,
// move the date grouping into a single RPC. For now, the per-day cost is
// O(7 × ceil(|dets|/50)) Supabase reads.

import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { authorizedGdsForDateWithTemp, countLedgerForStore, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import type { IdofEntry } from '@/types/master-lists'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type SparklineDay = { date: string; pct: number }

/** Pure: convert SparklineDay[] to the number[] that TrendSparkline accepts.
 *  pct values are already 0–100. Returns the same array length.
 *  Exposed for unit-testing the math in isolation from the IO reader. */
export function buildSparklinePoints(daily: SparklineDay[]): number[] {
  return daily.map((d) => Math.round(d.pct))
}

/** Reader: last 7 PHT days of aggregate coverage % for the supplied detachments.
 *  Days are oldest-first. If detachmentIds is empty, returns 7 zero-points.
 *  `readFailed` is true iff the IDOF read failed (every store then drops out of the average, so the 0%s are
 *  "unknown", not real zero coverage); false on success and for an empty scope. */
export async function getSaCoverageSparkline(
  supabase: unknown,
  detachmentIds: string[],
): Promise<{ days: SparklineDay[]; latestPct: number; readFailed: boolean }> {
  const empty7 = (): SparklineDay[] => {
    const today = getRequestTodayPHT()
    return Array.from({ length: 7 }, (_, i) => ({
      date: addDaysPHT(today, i - 6),
      pct: 0,
    }))
  }

  if (detachmentIds.length === 0) {
    return { days: empty7(), latestPct: 0, readFailed: false }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const today = getRequestTodayPHT()
  const ids = [...new Set(detachmentIds.filter(Boolean))]

  // Step 1: Fetch IDOF entries for all detachments in scope (once — IDOFs
  // cover date ranges so the same rows serve all 7 days).
  // selectAllInChunks pages each chunk and throws on any error; a failed read leaves every store un-judged (never "uncovered"), so none gets the saved-count stand-in below.
  let idofRows: (IdofEntry & { detachment_id: string })[] = []
  let idofFailedIds = new Set<string>()
  let readFailed = false
  try {
    idofRows = await selectAllInChunks<IdofEntry & { detachment_id: string }>(ids, (chunk) =>
      sb.from('idof_entries').select('*').in('detachment_id', chunk), { tiebreak: 'id' })
  } catch (e) {
    console.warn('[sa-coverage-sparkline] IDOF read failed; card shows read-failed', { error: e })
    idofFailedIds = new Set(ids)
    readFailed = true
  }
  const idofByDet = new Map<string, IdofEntry[]>()
  for (const row of idofRows) {
    if (!row.detachment_id) continue
    const existing = idofByDet.get(row.detachment_id)
    if (existing) existing.push(row)
    else idofByDet.set(row.detachment_id, [row])
  }

  // Step 1b: the stores' saved counts + status (chunked like the IDOF read), so a store no permanent IDOF covers is
  // judged on its saved ds_count/ns_count. (a) the IDOF read above has no date filter, so idofCoversStore(rows) is the
  // whole-store answer.
  const storeRows = await selectInChunks<{ id: string; ds_count: number | null; ns_count: number | null; status: string; start_date: string | null }>(
    ids,
    (chunk) => sb.from('detachments').select('id, ds_count, ns_count, status, start_date').in('id', chunk),
  )
  const ledgerByDet = new Map<string, IdofEntry[]>()
  for (const st of storeRows) {
    // A failed IDOF read is not "uncovered": keep the pre-rule line for that store (no stand-in).
    if (idofFailedIds.has(st.id)) continue
    const rows = idofByDet.get(st.id) ?? []
    ledgerByDet.set(st.id, countLedgerForStore(rows, st, idofCoversStore(rows)))
  }

  // Step 2: For each of the last 7 PHT days, count guard_soundoffs type='start'
  // per detachment. Use addDaysPHT(today, -6) .. today (oldest first).
  const days: SparklineDay[] = []

  for (let dayOffset = -6; dayOffset <= 0; dayOffset++) {
    const dateStr = addDaysPHT(today, dayOffset)
    const { gteUtc, lteUtc } = phtDayBoundsUtc(dateStr)

    // Count distinct guard_id per detachment (mirrors understaffed anomaly rule).
    // Chunked to respect the 50-id URL-length limit.
    const soundoffRows = await selectInChunks<{ detachment_id: string | null; guard_id: string }>(
      ids,
      (chunk) =>
        sb
          .from('guard_soundoffs')
          .select('detachment_id, guard_id')
          .eq('type', 'start')
          .gte('submitted_at', gteUtc)
          .lte('submitted_at', lteUtc)
          .in('detachment_id', chunk)
          .is('deleted_at', null),
    )

    // Group by detachment → distinct guard count
    const presentByDet = new Map<string, Set<string>>()
    for (const r of soundoffRows) {
      if (!r.detachment_id) continue
      const s = presentByDet.get(r.detachment_id)
      if (s) s.add(r.guard_id)
      else presentByDet.set(r.detachment_id, new Set([r.guard_id]))
    }

    // For each detachment with IDOF coverage on this date, compute pct.
    // Average across detachments that have authorized > 0.
    let totalPct = 0
    let count = 0
    for (const id of ids) {
      const idofs = ledgerByDet.get(id) ?? idofByDet.get(id) ?? []
      // Effective (permanent + temporary, jointly clamped) — owner decision
      // 2026-09-24: coverage is judged against what is actually required.
      const authorized =
        authorizedGdsForDateWithTemp(idofs, dateStr, 'day').effective +
        authorizedGdsForDateWithTemp(idofs, dateStr, 'night').effective
      if (authorized <= 0) continue // no IDOF → skip from average
      const onDuty = presentByDet.get(id)?.size ?? 0
      const pct = Math.min(100, (onDuty / authorized) * 100)
      totalPct += pct
      count++
    }

    const avgPct = count > 0 ? totalPct / count : 0
    days.push({ date: dateStr, pct: avgPct })
  }

  const latestPct = days.length > 0 ? days[days.length - 1].pct : 0
  return { days, latestPct, readFailed }
}
