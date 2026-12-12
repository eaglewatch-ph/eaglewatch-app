// The Launchpad "allowances to fill in" tile count: stored rows with no Client, no Agency and no count override — over EVERY row
// of the table, closed ranges included (legacy, unchanged for unpooled people). Pooling (plan E2): the adjustment classifies the
// SAME population — every blank row of the pool members, any range — by (detachment, person) role: a counted-on-main sub row never
// needs its own actual, and a main row is covered once any sub row of the same person has money recorded (E-R5).
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadPoolScope } from './pool-scope-loader'
import { pooledBlankRowsNotMissing } from './pool-scope'

export async function countPendingAllowanceReviewRows(
  supabase: any, // Supabase client boundary
  today: string,
): Promise<number> {
  const { count, error } = await supabase
    .from('detachment_supervisor_allowance')
    .select('detachment_id', { count: 'exact', head: true })
    .is('client_subsidized', null).is('agency_subsidized', null).is('count_override', null)
  if (error) throw error
  const base = count ?? 0
  const subs = await fetchAllRows<{ id: string }>(() => supabase.from('detachments').select('id').not('parent_detachment_id', 'is', null))
  if (subs.length === 0) return base
  // Live tile: pool membership is judged at today's topology.
  const loaded = await loadPoolScope(supabase, subs.map((s) => s.id), today, { topologyDate: today })
  // Same population as `base`: blank rows of any effective range, restricted to the pool members.
  const blank = await selectAllInChunks<{ detachment_id: string; employee_id: string }>(loaded.memberIds, (chunk) =>
    supabase.from('detachment_supervisor_allowance').select('detachment_id, employee_id')
      .is('client_subsidized', null).is('agency_subsidized', null).is('count_override', null).in('detachment_id', chunk))
  return Math.max(0, base - pooledBlankRowsNotMissing(loaded.scope, blank))
}
