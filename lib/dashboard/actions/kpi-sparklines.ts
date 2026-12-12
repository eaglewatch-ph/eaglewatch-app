'use server'
// lib/dashboard/actions/kpi-sparklines.ts
// Reads the last 7 days of kpi_daily_snapshots rows and returns a per-key
// sparkline + latest value. Called from AdminDashboard to hydrate KpiStrip.
//
// Constants + types live in ../kpi-keys.ts because 'use server' files can
// only export async functions.
import { getAdminUserId } from '@/lib/dashboard/auth'
import { createClient } from '@/lib/supabase/server'
import { KPI_KEYS, type KpiKey, type KpiSparkline } from '@/lib/dashboard/kpi-keys'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export async function getKpiSparklines(): Promise<Record<KpiKey, KpiSparkline>> {
  // RLS gate — throws if not admin
  await getAdminUserId()

  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('kpi_daily_snapshots')
    .select('kpi_key, day, value')
    .gte('day', addDaysPHT(getRequestTodayPHT(), -7))
    .order('day', { ascending: true })

  if (error) {
    console.error('[kpi-sparklines] query failed:', error)
    // Return empty defaults so the strip renders with '—' rather than crashing
    return Object.fromEntries(
      KPI_KEYS.map((k) => [k, { latest: null, sparkline: [] }])
    ) as unknown as Record<KpiKey, KpiSparkline>
  }

  const rows = (data ?? []) as { kpi_key: string; day: string; value: number | null }[]

  // Group by kpi_key (already ordered by day ascending from the query)
  const grouped: Partial<Record<KpiKey, Array<number | null>>> = {}
  for (const row of rows) {
    const key = row.kpi_key as KpiKey
    if (!KPI_KEYS.includes(key)) continue
    if (!grouped[key]) grouped[key] = []
    grouped[key]!.push(row.value)
  }

  // Build result: fill missing keys with empty defaults
  const result = {} as Record<KpiKey, KpiSparkline>
  for (const key of KPI_KEYS) {
    const sparkline = grouped[key] ?? []
    // latest = most recent non-null (sparkline is ascending so scan from end)
    let latest: number | null = null
    for (let i = sparkline.length - 1; i >= 0; i--) {
      if (sparkline[i] != null) {
        latest = sparkline[i]!
        break
      }
    }
    result[key] = { latest, sparkline }
  }

  return result
}
