// lib/dashboard/health/cards/donut.ts
// Workforce Status Donut card compute module (§3.7).
// Classification: 'operations' (no 'human-resources' in AdminClassification).
// Segments = 4-tier status sets from lib/employee-statuses.ts, filtered to guards.
//
// COUNT QUERIES, NOT ROW FETCHES: employees has ~11k rows and PostgREST caps
// each request at db-max-rows (1000) — an unpaginated SELECT silently truncates
// and the donut lies. `{ count: 'exact', head: true }` returns the true count
// with zero rows transferred. 4 parallel head-count queries total.

import {
  EMPLOYEE_IN_PROCESS_STATUSES,
  EMPLOYEE_II_ACTIVE_STATUSES,
  EMPLOYEE_III_TEMP_INACTIVE_STATUSES,
  EMPLOYEE_INACTIVE_STATUSES,
} from '@/lib/employee-statuses'
import type { WorkforceDonutData, DonutSegment } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'

export type TierCounts = { tier1: number; tier2: number; tier3: number; tier4: number }

/** Pure helper — exported for unit tests. Maps tier counts → segments + activeTotal.
 *  activeTotal = Tier II + Tier III (owner's model: active workforce = everyone
 *  except terminal + in-process — matches EMPLOYEE_ACTIVE_WORKFORCE_STATUSES). */
export function buildDonut(counts: TierCounts): Pick<WorkforceDonutData, 'segments' | 'activeTotal'> {
  const segments: DonutSegment[] = [
    { label: 'I — In Process',       colorKey: 'tier1', count: counts.tier1 },
    { label: 'II — Active',          colorKey: 'tier2', count: counts.tier2 },
    { label: 'III — Temp Inactive',  colorKey: 'tier3', count: counts.tier3 },
    { label: 'IV — Permanently Out', colorKey: 'tier4', count: counts.tier4 },
  ]
  return { segments, activeTotal: counts.tier2 + counts.tier3 }
}

async function countGuardsIn(
  supabase: SupabaseClient,
  statuses: readonly string[],
): Promise<number> {
  const { count, error } = await (supabase as any)
    .from('employees')
    .select('id', { count: 'exact', head: true })
    .eq('employee_type', 'guard')
    .in('status', [...statuses])
  if (error) throw error
  return count ?? 0
}

export async function computeDonut(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<WorkforceDonutData> {
  try {
    const [tier1, tier2, tier3, tier4] = await Promise.all([
      countGuardsIn(ctx.supabase, EMPLOYEE_IN_PROCESS_STATUSES),
      countGuardsIn(ctx.supabase, EMPLOYEE_II_ACTIVE_STATUSES),
      countGuardsIn(ctx.supabase, EMPLOYEE_III_TEMP_INACTIVE_STATUSES),
      countGuardsIn(ctx.supabase, EMPLOYEE_INACTIVE_STATUSES),
    ])
    return { ...buildDonut({ tier1, tier2, tier3, tier4 }), asOfMs: Date.now() }
  } catch {
    return { unavailable: true, asOfMs: Date.now(), segments: [], activeTotal: 0 }
  }
}
