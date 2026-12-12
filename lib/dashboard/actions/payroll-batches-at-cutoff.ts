// lib/dashboard/actions/payroll-batches-at-cutoff.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { Severity } from '@/lib/dashboard/types'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// "Payroll batches at cutoff" — payroll_periods with `dmc_submission_date`
// in the next 7 PHT days, with a per-period DTR confirmation rate so the
// admin can see which periods are at risk.
//
// SIMPLIFICATION (per plan §H12):
// ─────────────────────────────────────────────────────────────────────────
// `payroll_periods.dmc_submission_date` is the canonical "DMC must be
// submitted by" cutoff in the codebase (used today in
// `app/dashboard/admin/clients/payroll-periods/PayrollPeriodsTable.tsx`).
// `payroll_release_date` is when payroll is actually released; cutoff
// for DMC submission is the earlier signal the admin acts on, so we use
// it. Periods with `dmc_submission_date IS NULL` are skipped because
// they have no enforceable cutoff date.
//
// Per-period DTR confirmation rate is computed across ALL `dtr_entries`
// whose `work_date` falls within the period's `start_date..end_date`
// AND whose detachment belongs to the period's `batch_id`. The
// confirmation rate = confirmed / total. We avoid a SECURITY DEFINER
// RPC by pulling the dtr_entries in one query and partitioning in JS;
// the 7-day cutoff window typically yields 1-3 active periods, and a
// payroll period spans ~14 days so the per-period dtr_entries set is
// bounded.
//
// Returns the richer PayrollBatchesCardData shape (not the generic
// CardData) so the card can render per-batch progress bars.
// ─────────────────────────────────────────────────────────────────────────

export type PayrollBatchAtCutoff = {
  id: string
  label: string             // period_code + batch number
  periodLabel: string       // "May 12 - May 25"
  cutoffLabel: string       // "May 28"
  daysToCutoff: number
  confirmPct: number        // 0-100
}

export type PayrollBatchesCardData = {
  heroNum: number
  severity: Severity
  batches: PayrollBatchAtCutoff[]
  asOfMs: number
  viewAllHref: string
}

const fmtShortDate = (yyyyMmDd: string): string => {
  // Render YYYY-MM-DD as "May 28" in en-PH using UTC noon anchor so
  // weekday/month are stable regardless of host TZ.
  return new Date(`${yyyyMmDd}T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

const daysBetweenPHT = (fromYyyyMmDd: string, toYyyyMmDd: string): number => {
  // Difference in whole days between two PHT-anchored dates.
  const a = new Date(`${fromYyyyMmDd}T12:00:00Z`).getTime()
  const b = new Date(`${toYyyyMmDd}T12:00:00Z`).getTime()
  return Math.round((b - a) / (24 * 60 * 60 * 1000))
}

export async function getPayrollBatchesAtCutoffData(): Promise<PayrollBatchesCardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const horizon = addDaysPHT(today, 7)

  const [periodsResult, batchesResult] = await Promise.all([
    // Periods with dmc_submission_date in [today, +7d].
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('payroll_periods')
      .select('id, period_code, start_date, end_date, batch_id, dmc_submission_date, status')
      .gte('dmc_submission_date', today)
      .lte('dmc_submission_date', horizon)
      .not('dmc_submission_date', 'is', null)
      .order('dmc_submission_date', { ascending: true }),
    // All active payroll batches — small table (~10 rows), cheap to grab.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('payroll_batches')
      .select('id, batch_number')
      .eq('active', true),
  ])

  if (periodsResult.error)  throw new Error(`Payroll batches at cutoff — periods fetch failed: ${periodsResult.error.message}`)
  if (batchesResult.error)  throw new Error(`Payroll batches at cutoff — batches fetch failed: ${batchesResult.error.message}`)

  type Period = {
    id: string
    period_code: string
    start_date: string
    end_date: string
    batch_id: string
    dmc_submission_date: string
    status: 'open' | 'closed'
  }
  type Batch = { id: string; batch_number: number }

  const periods = (periodsResult.data ?? []) as Period[]
  const batches = (batchesResult.data ?? []) as Batch[]

  if (periods.length === 0) {
    return {
      heroNum: 0,
      severity: 'ok',
      batches: [],
      asOfMs: Date.now(),
      viewAllHref: '/dashboard/admin/clients/payroll-periods',
    }
  }

  const batchNumById = new Map(batches.map(b => [b.id, b.batch_number]))

  // Compute the overall date range covering all in-window periods, plus
  // the union of batch_ids. Use that to bound a single dtr_entries fetch
  // — far cheaper than N round-trips.
  const minStart = periods.reduce((acc, p) => p.start_date < acc ? p.start_date : acc, periods[0].start_date)
  const maxEnd   = periods.reduce((acc, p) => p.end_date   > acc ? p.end_date   : acc, periods[0].end_date)
  const periodBatchIds = [...new Set(periods.map(p => p.batch_id))]

  // Detachments in the relevant batches — needed to scope dtr_entries by
  // batch. detachments.batch_id is the join key per
  // `lib/dtr-scope.ts:periodLockState`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detsResult = await (supabase as any).from('detachments')
    .select('id, batch_id')
    .in('batch_id', periodBatchIds)
    .limit(2000)
  if (detsResult.error) throw new Error(`Payroll batches at cutoff — detachments fetch failed: ${detsResult.error.message}`)
  type Det = { id: string; batch_id: string | null }
  const dets = (detsResult.data ?? []) as Det[]

  const batchByDetId = new Map<string, string>()
  for (const d of dets) {
    if (d.batch_id) batchByDetId.set(d.id, d.batch_id)
  }

  // dtr_entries across the union range, scoped to detachments in the relevant
  // batches. Page through ALL rows — PostgREST caps any single request at 1000,
  // and a silent undercount could mark a critical batch (≤80% confirmed within
  // 1 day of cutoff) as "ok" severity. (.order('id') gives offset paging a
  // stable total order.)
  type DtrRow = { detachment_id: string; work_date: string; confirmed_at: string | null }
  let dtrRows: DtrRow[]
  try {
    // Only rows of these batches' detachments are ever counted below (batchByDetId), so read just those, chunked.
    dtrRows = await selectAllInChunks<DtrRow>(dets.map(d => d.id), (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('dtr_entries')
        .select('detachment_id, work_date, confirmed_at')
        .gte('work_date', minStart)
        .lte('work_date', maxEnd)
        .in('detachment_id', chunk))
  } catch (e) {
    throw new Error(`Payroll batches at cutoff — dtr_entries fetch failed: ${e instanceof Error ? e.message : String(e)}`)
  }

  // Partition rows by (batch_id, work_date) — we already have the
  // dtr_entries' batch via the detachment lookup. Then per-period we
  // sum totals + confirmed counts within (batch_id, period.start..end).
  type Counts = { total: number; confirmed: number }
  const result: PayrollBatchAtCutoff[] = periods.map(p => {
    const counts: Counts = { total: 0, confirmed: 0 }
    for (const r of dtrRows) {
      const bid = batchByDetId.get(r.detachment_id)
      if (bid !== p.batch_id) continue
      if (r.work_date < p.start_date || r.work_date > p.end_date) continue
      counts.total += 1
      if (r.confirmed_at) counts.confirmed += 1
    }
    const confirmPct = counts.total > 0 ? (counts.confirmed / counts.total) * 100 : 0
    const batchNum = batchNumById.get(p.batch_id)
    const batchLabel = batchNum != null ? `Batch ${batchNum}` : `Batch ?`
    return {
      id: p.id,
      label: `${batchLabel} · ${p.period_code}`,
      periodLabel: `${fmtShortDate(p.start_date)} – ${fmtShortDate(p.end_date)}`,
      cutoffLabel: fmtShortDate(p.dmc_submission_date),
      daysToCutoff: Math.max(0, daysBetweenPHT(today, p.dmc_submission_date)),
      confirmPct,
    }
  }).sort((a, b) => a.daysToCutoff - b.daysToCutoff)

  // Severity: a batch is "critical" if its cutoff is within 1 day AND
  // its confirmation rate is below 80% — that's a payroll-at-risk
  // situation. >=3 critical = danger, >=1 critical = warn.
  const criticalCount = result.filter(b => b.daysToCutoff <= 1 && b.confirmPct < 80).length
  const severity: Severity =
    criticalCount >= 3 ? 'danger' :
    criticalCount >= 1 ? 'warn'   : 'ok'

  return {
    heroNum: result.length,
    severity,
    batches: result,
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/clients/payroll-periods',
  }
}
