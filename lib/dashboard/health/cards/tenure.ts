// lib/dashboard/health/cards/tenure.ts
// Tenure Tiers card compute module (§3.5).
// Classification: 'operations'.
//
// Tenure = open episode start_date (exit_reason IS NULL); fallback employees.start_date.
// Denominator = EMPLOYEE_TENURE_COUNTED_STATUSES (= EMPLOYEE_ACTIVE_WORKFORCE_STATUSES).

import { EMPLOYEE_TENURE_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { tenureBand } from '../helpers'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { TenureTierData, TenureBandCount, TenureBand } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'

type TenureRow = {
  id: string
  status?: string // not read by the bands; the compute no longer selects it
  episode_start: string | null
  employee_start: string | null
}

const ALL_BANDS: TenureBand[] = ['<6mo', '6-24mo', '2-5y', '5y+', 'unknown']

/** Pure helper — exported for unit tests. */
export function buildTenureBands(rows: TenureRow[], today: string): TenureBandCount[] {
  const counts: Record<TenureBand, number> = {
    '<6mo': 0, '6-24mo': 0, '2-5y': 0, '5y+': 0, 'unknown': 0,
  }
  for (const row of rows) {
    const start = row.episode_start ?? row.employee_start
    const band = tenureBand(start, today)
    counts[band]++
  }
  return ALL_BANDS.map(band => ({ band, count: counts[band] }))
}

export async function computeTenure(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<TenureTierData> {
  // PostgREST caps every request at db-max-rows (1000); the denominator set is
  // ~7k+ employees, so BOTH fetches page through fetchAllRows. The episode set
  // is fetched as ONE paginated stream (open episodes ≈ one per active employee)
  // and joined in JS — never N sequential .in() chunk round-trips.
  try {
    const [empRows, episodeRows] = await Promise.all([
      fetchAllRows<{ id: string; start_date: string | null }>(() =>
        (ctx.supabase as any)
          .from('employees')
          .select('id, start_date')
          .eq('employee_type', 'guard')
          .in('status', [...EMPLOYEE_TENURE_COUNTED_STATUSES])
          .order('id'),
      ),
      fetchAllRows<{ employee_id: string; start_date: string }>(() =>
        (ctx.supabase as any)
          .from('employee_employment_episodes')
          .select('employee_id, start_date')
          .is('exit_reason', null)
          .not('start_date', 'is', null)
          .order('employee_id'),
      ),
    ])

    if (empRows.length === 0) {
      return { bands: ALL_BANDS.map(band => ({ band, count: 0 })), total: 0, asOfMs: Date.now() }
    }

    const episodeMap = new Map<string, string>() // employee_id → earliest open episode start_date
    for (const ep of episodeRows) {
      const existing = episodeMap.get(ep.employee_id)
      if (!existing || ep.start_date < existing) {
        episodeMap.set(ep.employee_id, ep.start_date)
      }
    }

    const rows: TenureRow[] = empRows.map(e => ({
      id: e.id,
      episode_start: episodeMap.get(e.id) ?? null,
      employee_start: e.start_date,
    }))

    const bands = buildTenureBands(rows, ctx.today)
    const total = bands.reduce((s, b) => s + b.count, 0)

    return { bands, total, asOfMs: Date.now() }
  } catch {
    return { unavailable: true, asOfMs: Date.now(), bands: [], total: 0 }
  }
}
