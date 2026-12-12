// lib/ci-stats/own-filed-ids.ts
// The ids of the live incidents the viewing SA filed. The stats board's rows
// (ci_stats_now / ci_stats_rows) carry no submitted_by, and an SA can only
// "Take this case" on a case they filed (RLS), so the board and the detail
// panel derive the take affordance from this set. Admins pick, never take, and
// non-SA viewers get no control — neither needs the read.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export async function loadOwnFiledIds(supabase: Db, viewer: { isAdmin: boolean; isSa: boolean; userId: string }): Promise<string[]> {
  if (viewer.isAdmin || !viewer.isSa) return []
  try {
    const rows = await fetchAllRows<{ id: string }>(() =>
      supabase.from('sa_critical_incidents').select('id').eq('submitted_by', viewer.userId).is('deleted_at', null),
    )
    return rows.map((r) => r.id)
  } catch (e) {
    // Fail closed: no ids → no Take button on the stats page (the incident page
    // still offers it), never a button that can only fail.
    console.error('[ci-stats] own-filed incident ids read failed', { error: e })
    return []
  }
}
