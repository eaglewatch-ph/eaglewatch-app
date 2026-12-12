// Shared reader: active guards whose sound-offs consistently land on a store
// OTHER than their home assignment (employees.detachment_id). Surfaced as an
// admin anomaly (rule + drill page); the drill page can file an Assignment
// Order to move each guard's home to the store they actually cover.
//
// The heavy lifting (dominant-recent aggregation, thresholds) lives in the
// `v_misfiled_guards` DB view so the rule, the drill list, and the reassign
// re-scope all read one consistent definition. See migration
// 20260722120000_v_misfiled_guards.sql.
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type MisfiledGuard = {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string
  home_detachment_id: string | null
  home_name: string | null
  actual_detachment_id: string
  actual_name: string | null
  recent_soundoffs: number
  last_filed: string | null
  home_client_id: string | null
  home_client_name: string | null
  actual_client_id: string | null
  actual_client_name: string | null
}

/**
 * All active guards flagged as misfiled, most-drifted (highest recent count)
 * first. `fetchAllRows` pages past PostgREST's 1000-row cap so the card badge
 * count and the drill list / CSV stay complete as the cohort grows.
 */
export async function getMisfiledGuards(
  supabase: SupabaseClient,
): Promise<MisfiledGuard[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return fetchAllRows<MisfiledGuard>(() => (supabase as any)
    .from('v_misfiled_guards')
    .select('id, full_name, guard_code, status, home_detachment_id, home_name, actual_detachment_id, actual_name, recent_soundoffs, last_filed, home_client_id, home_client_name, actual_client_id, actual_client_name')
    .order('recent_soundoffs', { ascending: false })
    .order('id', { ascending: true }))
}
