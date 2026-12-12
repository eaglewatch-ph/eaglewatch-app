// lib/inspections/monthly-scores.ts
//
// Average inspection score per PHT month (the trend card on the SP inspection list pages), computed in the database by
// sp_inspection_monthly_scores over the visit instant (inspected_at) so it does not depend on the 500-row list the page shows.
// SECURITY INVOKER: RLS applies through the caller; `scope` carries the same viewer/page filters as the list's records query.
import { addMonthsPHT, monthBoundsPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { scopeToRpcArgs, type LastInspectedScope, type SpInspectionClient } from '@/lib/inspections/rpc-scope'

/** Months shown by the trend, the current one included. */
export const TREND_MONTHS = 6

/** The trend's 'YYYY-MM' keys, oldest first, ending with the PHT month of `today` ("YYYY-MM-DD"). Correct across a year boundary. */
export function trendMonthKeys(today: string): string[] {
  const firstOfThisMonth = monthBoundsPHT(today.slice(0, 7)).from
  return Array.from({ length: TREND_MONTHS }, (_, i) => addMonthsPHT(firstOfThisMonth, i - (TREND_MONTHS - 1)).slice(0, 7))
}

type Row = { month: string | null; avg_score: number | string | null; scored_count: number | string | null }

/**
 * @returns 'YYYY-MM' -> { avg, count } for the months that have scored visits, or `undefined` when the read failed.
 *          Never throws: a failed read must not take the whole list page down.
 */
export async function fetchMonthlyScores(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { client: SpInspectionClient; today: string; scope?: LastInspectedScope },
): Promise<Record<string, { avg: number; count: number }> | undefined> {
  const { client, today, scope } = opts
  try {
    // PHT midnight of the first day of the oldest trend month.
    const since = phtDayBoundsUtc(`${trendMonthKeys(today)[0]}-01`).gteUtc
    const { data, error } = await supabase.rpc('sp_inspection_monthly_scores', { p_client: client, p_since: since, ...scopeToRpcArgs(scope) })
    if (error) {
      // the PostgREST error text is not logged (constant message + code only)
      console.error('[sp-monthly-scores] read failed', { client, code: error.code })
      return undefined
    }
    if (!Array.isArray(data)) return undefined
    const out: Record<string, { avg: number; count: number }> = {}
    for (const r of data as Row[]) {
      const avg = Number(r.avg_score)
      const count = Number(r.scored_count)
      if (!r.month || r.avg_score == null || !Number.isFinite(avg) || !Number.isFinite(count)) continue
      out[r.month] = { avg, count }
    }
    return out
  } catch (error) {
    console.error('[sp-monthly-scores] read failed', { client, error })
    return undefined
  }
}
