// lib/manhour/period-snapshot.ts
// Daily cron worker: recompute manhour_period_totals for the trailing 8
// half-month buckets (current + previous always; missing buckets self-heal).
// Covers active stores plus auto-closed stores for every bucket that starts on or before their last day
// (end_date), so the totals of a store that has since closed keep being reproduced. The writer only UPSERTS
// (and fills NULL temporary_hours); it never deletes, so a closed store's existing history is never lost.
// Mirrors coverage-health-refresh.ts: fetchAllRows + chunked upserts, admin client.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { todayPHT } from '@/lib/datetime/pht'
import { servedOrFilter } from '@/lib/detachments/served-on'
import { halfMonthKey, halfMonthStart, halfMonthEnd, defaultWindow } from '@/lib/manhour/crosscheck-trend'
import { computeBilledHours, computeTemporaryHours, pickTargetBuckets, planTemporaryBackfill, type BilledIdofRow } from './period-snapshot-pure'

const IDOF_BILLED_COLUMNS =
  'detachment_id, request_type, start_date, end_date, hours_per_day, ' +
  'sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, ' +
  'sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count'

export type PeriodSnapshotResult = {
  ok: true
  buckets: string[]
  detachments: number
  rowsUpserted: number
  /** Existing rows whose NULL temporary_hours was filled (billed/actual kept). */
  rowsBackfilled: number
  computedAt: string
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function runManhourPeriodSnapshot(admin: any): Promise<PeriodSnapshotResult> {
  const today = todayPHT()
  const computedAt = new Date().toISOString()
  const windowStart = halfMonthStart(defaultWindow(halfMonthKey(today), 8).fromKey)

  const [detRows, idofRows, tempIdofRows, existingRows] = await Promise.all([
    // Coarse filter (active, or closed on/after the window start); the per-bucket rule below is exact on end_date.
    fetchAllRows<{ id: string; status: string; end_date: string | null }>(() =>
      // pii-read: open-columns — the filter is built from status, end date and other open columns
      admin.from('detachments').select('id, status, end_date').or(servedOrFilter(windowStart)),
    ),
    // Permanent-baseline IDOF rows overlapping the 8-bucket window (period-delta parity).
    // NB: the .lte assumes start_date is never NULL (true on live; same assumption as
    // the coverage-health loader) — computeBilledHours itself treats null as always-active.
    fetchAllRows<BilledIdofRow & { detachment_id: string | null }>(() =>
      admin.from('idof_entries').select(IDOF_BILLED_COLUMNS)
        .eq('post_type', 'permanent')
        .lte('start_date', halfMonthEnd(halfMonthKey(today)))
        .or(`end_date.is.null,end_date.gte.${windowStart}`),
    ),
    // Temporary-post IDOF rows (augmentation / temporary reduction) over the
    // same window — feeds computeTemporaryHours. Never mixed into billed_hours.
    fetchAllRows<BilledIdofRow & { detachment_id: string | null }>(() =>
      admin.from('idof_entries').select(IDOF_BILLED_COLUMNS)
        .eq('post_type', 'temporary')
        .lte('start_date', halfMonthEnd(halfMonthKey(today)))
        .or(`end_date.is.null,end_date.gte.${windowStart}`),
    ),
    // manhour_period_totals has no `id` — its PK is (detachment_id, period_start).
    // temporary_hours is read to find rows still carrying the NULL "not
    // computed yet" marker — the backfill below fills them.
    fetchAllRows<{ detachment_id: string; period_start: string; temporary_hours: number | string | null }>(
      () => admin.from('manhour_period_totals').select('detachment_id, period_start, temporary_hours').gte('period_start', windowStart),
      1000,
      { tiebreak: ['detachment_id', 'period_start'] },
    ),
  ])

  const detIds = detRows.map(r => r.id)
  /** Active stores always; a closed store only for buckets that start on or before its last day. */
  const idsForBucket = (periodStart: string) =>
    detRows.filter(r => r.status !== 'terminated' || (r.end_date != null && r.end_date >= periodStart)).map(r => r.id)
  const idofByDet = new Map<string, BilledIdofRow[]>()
  for (const r of idofRows) {
    if (!r.detachment_id) continue
    if (!idofByDet.has(r.detachment_id)) idofByDet.set(r.detachment_id, [])
    idofByDet.get(r.detachment_id)!.push(r)
  }
  const tempIdofByDet = new Map<string, BilledIdofRow[]>()
  for (const r of tempIdofRows) {
    if (!r.detachment_id) continue
    if (!tempIdofByDet.has(r.detachment_id)) tempIdofByDet.set(r.detachment_id, [])
    tempIdofByDet.get(r.detachment_id)!.push(r)
  }

  const targets = pickTargetBuckets(today, new Set(existingRows.map(r => r.period_start)))
  let rowsUpserted = 0
  const rewritten = new Set<string>() // `${detachment_id}|${period_start}` written by the pass below

  for (const key of targets) {
    const periodStart = halfMonthStart(key)
    const periodEnd = halfMonthEnd(key)

    const bucketIds = idsForBucket(periodStart)

    // Actual: one RPC per bucket, all detachments (POSTed body — no URL cap).
    const { data: sums, error } = await admin.rpc('compute_dtr_shift_sums', {
      p_detachment_ids: bucketIds,
      p_period_start: periodStart,
      p_period_end: periodEnd,
    })
    if (error) throw new Error(`compute_dtr_shift_sums failed for ${key}: ${error.message}`)
    const actualByDet = new Map<string, number>()
    for (const s of (sums ?? []) as Array<{ detachment_id: string; ds_actual_hrs: number; ns_actual_hrs: number }>) {
      actualByDet.set(s.detachment_id, Number(s.ds_actual_hrs ?? 0) + Number(s.ns_actual_hrs ?? 0))
    }

    const rows = bucketIds.map(id => ({
      detachment_id: id,
      period_start: periodStart,
      period_end: periodEnd,
      billed_hours: computeBilledHours(idofByDet.get(id) ?? [], periodStart, periodEnd),
      actual_hours: actualByDet.get(id) ?? 0, // RPC omits detachments with no DTR activity in the period — fill zeros
      temporary_hours: computeTemporaryHours(idofByDet.get(id) ?? [], tempIdofByDet.get(id) ?? [], periodStart, periodEnd),
      computed_at: computedAt,
    }))

    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500)
      const { error: upErr } = await admin
        .from('manhour_period_totals')
        .upsert(chunk, { onConflict: 'detachment_id,period_start' })
      if (upErr) throw new Error(`manhour_period_totals upsert failed for ${key}: ${upErr.message}`)
    }
    rowsUpserted += rows.length
    for (const r of rows) rewritten.add(`${r.detachment_id}|${periodStart}`)
  }

  // Backfill temporary_hours on existing rows that predate the column (NULL),
  // active detachment or not — billed/actual on those rows are NOT touched.
  // Rows the pass above just upserted already carry a value, so skip them.
  const nullRows = existingRows.filter(
    r => r.temporary_hours == null && !rewritten.has(`${r.detachment_id}|${r.period_start}`),
  )
  let rowsBackfilled = 0
  for (const g of planTemporaryBackfill(nullRows, idofByDet, tempIdofByDet)) {
    for (let i = 0; i < g.detachment_ids.length; i += 50) {
      const chunk = g.detachment_ids.slice(i, i + 50)
      const { data: updated, error: bfErr } = await admin
        .from('manhour_period_totals')
        .update({ temporary_hours: g.temporary_hours })
        .eq('period_start', g.period_start)
        .is('temporary_hours', null)
        .in('detachment_id', chunk)
        .select('detachment_id')
      if (bfErr) throw new Error(`manhour_period_totals temporary_hours backfill failed for ${g.period_start}: ${bfErr.message}`)
      rowsBackfilled += (updated ?? []).length
    }
  }

  return { ok: true, buckets: targets, detachments: detIds.length, rowsUpserted, rowsBackfilled, computedAt }
}
