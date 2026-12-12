// lib/deployment-stats/kpi-fill-load.ts
//
// Server-only loader for the Departmental KPIs monthly auto-fill: pulls the
// daily stat rows the fill registry reads (via ./load) plus the IDOF ledger
// entries, and hands both to the pure aggregation in ./kpi-app-fill. All
// shaping stays pure and vitest-covered there — this file is DB I/O only.
//
// It also reads the weekly-import state for the same range (which days still
// await a roster import) — and only to reduce it, on the server, to the months
// that hold such a day (KpiAppMonthly.awaitingMonths); the per-day state rows
// never reach the browser (hard rule h23).

import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadImportState, loadStats } from './load'
import {
  buildKpiAppMonthly,
  kpiFillDailyMetricKeys,
  kpiFillDoc201From,
  kpiFillLoadFrom,
  type ExpiredHistoryLite,
  type IdofEntryLite,
  type KpiAppMonthly,
} from './kpi-app-fill'

/** First ledger day the IDOF rollup reads. Jun 2026 = the first month after
 *  the one-time Apr/May baseline import, whose 199+207 bulk entries carry no
 *  import marker and would otherwise read as monthly change requests. The
 *  registry's idof fillFrom months start here too — keep in lockstep. */
const IDOF_LEDGER_FROM = '2026-06-01'

async function loadIdofEntries(sb?: SupabaseClient, through?: string): Promise<IdofEntryLite[]> {
  const supabase = sb ?? (await createClient())

  const rows = await fetchAllRows<{
    start_date: string
    request_type: string
    mon_count: number | null
    tue_count: number | null
    wed_count: number | null
    thu_count: number | null
    fri_count: number | null
    sat_count: number | null
    sun_count: number | null
  }>(
    () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q = (supabase as any)
        .from('idof_entries')
        .select('start_date, request_type, mon_count, tue_count, wed_count, thu_count, fri_count, sat_count, sun_count')
        .gte('start_date', IDOF_LEDGER_FROM)
        .order('start_date', { ascending: true })
      return through ? q.lte('start_date', through) : q
    },
    1000,
  )

  return rows.map((r) => ({
    start_date: r.start_date,
    request_type: r.request_type,
    dowCounts: [r.mon_count, r.tue_count, r.wed_count, r.thu_count, r.fri_count, r.sat_count, r.sun_count],
  }))
}

/** The expired-documents monthly history — the SAME doc201_expired_history RPC
 *  (company-wide, p_detachment_id null) the Expiring Files Overview table reads,
 *  so the KPI rows and that table show identical numbers. Closed months are
 *  frozen inside the RPC. Returns `null` on failure (the Expired 201 rows stay
 *  blank, nothing else on the page is affected); a successful query with no
 *  rows returns `[]`, which buildKpiAppMonthly reads as real zeros. */
async function loadExpiredHistoryRows(today: string, sb?: SupabaseClient): Promise<ExpiredHistoryLite[] | null> {
  try {
    const supabase = sb ?? (await createClient())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('doc201_expired_history', {
      p_start: kpiFillDoc201From(),
      p_today: today,
      p_detachment_id: null,
    })
    if (error) {
      console.error('[kpi-fill] doc201_expired_history', { error })
      return null
    }
    return ((data ?? []) as Array<{ month: string; doc_key: string; expired_count: number | string }>).map((r) => ({
      month: String(r.month),
      doc_key: r.doc_key,
      expired_count: Number(r.expired_count),
    }))
  } catch (error) {
    console.error('[kpi-fill] doc201_expired_history', { error })
    return null
  }
}

/**
 * The app-side monthly series for every auto-fill KPI row, as of today (PHT).
 * ~a dozen metric keys over ~4 months of daily rows plus a handful of ledger
 * entries — the reads run in parallel. Values an import estimate touches keep
 * their fractions and are flagged (estimated / mtdEstimated); months with a day
 * still awaiting an import are listed in awaitingMonths. On a database without
 * the import-state table the list is empty (loadImportState falls back).
 *
 * `sb` = the client every read goes through (omitted = the request's cookie client). `today` = the PHT day to
 * fill as of (omitted = the request's day, which needs a request: a cron has none, so it passes its own).
 * `through` = an explicit cutoff for every read (the report that ends yesterday passes yesterday): daily rows, the
 * IDOF ledger and the import state stop at it, and the expired-documents read counts expiry dates up to it. That read is
 * the live state, not a rebuilt past: the RPC's current-month branch reads the document records, pending renewals and
 * employee statuses as they are now, so a renewal filed today already leaves a cutoff-day count; only the expiry-date
 * bound moves with the cutoff (p_today is exclusive, so it gets the day after). It is NOT a different `today`:
 * `today` decides which month is the month-to-date preview, so a finished month stays finished.
 * `partial` is true when the expired-documents history could not be read, so the Expired 201 rows are blank.
 */
export async function loadKpiAppFill(sb?: SupabaseClient, today?: string, through?: string): Promise<KpiAppMonthly> {
  const day = today ?? getRequestTodayPHT()
  const cutoff = through ?? day
  const [dailyRows, idofEntries, expiredHistory, importState] = await Promise.all([
    loadStats({
      from: kpiFillLoadFrom(),
      to: cutoff,
      metricKeys: kpiFillDailyMetricKeys(),
      sources: ['app', 'manual'],
    }, sb),
    loadIdofEntries(sb, through),
    loadExpiredHistoryRows(through ? addDaysPHT(through, 1) : cutoff, sb),
    loadImportState(kpiFillLoadFrom(), cutoff, sb),
  ])
  return { ...buildKpiAppMonthly(dailyRows, idofEntries, day, expiredHistory, importState), partial: expiredHistory === null }
}
