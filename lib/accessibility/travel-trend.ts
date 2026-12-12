// lib/accessibility/travel-trend.ts
//
// Last-30-day series for the Flagged and Coverage tile sparklines. One tiny
// indexed read; TrendSparkline hides itself below 3 points (progressive fill
// during the first days after deploy).

import { createClient } from '@/lib/supabase/server'

export type TravelTrend = { flagged: number[]; coverage: number[] }

/** `failed` = the snapshot read failed: the series are empty and the page says so instead of silently hiding the sparklines. */
export async function loadTravelTrend(): Promise<TravelTrend & { failed: boolean }> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any)
    .from('travel_grade_snapshots')
    .select('snapshot_date, flagged, coverage_pct')
    .order('snapshot_date', { ascending: false })
    .limit(30)
  // status 0 with no data is a transport failure, not an empty snapshot table.
  if (error || (status === 0 && !data)) {
    console.warn('[accessibility/travel-trend] snapshot read failed')
    return { flagged: [], coverage: [], failed: true }
  }
  const rows = ((data ?? []) as Array<{ flagged: number; coverage_pct: number }>).reverse()
  return { flagged: rows.map((r) => r.flagged), coverage: rows.map((r) => r.coverage_pct), failed: false }
}
