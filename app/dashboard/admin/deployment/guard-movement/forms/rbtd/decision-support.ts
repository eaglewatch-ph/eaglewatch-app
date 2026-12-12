// app/dashboard/admin/deployment/guard-movement/forms/rbtd/decision-support.ts
//
// SERVER-ONLY DB readers for RBTD form autofills. Not 'use server'.
// Wrap via decision-support-actions.ts for client consumption.

import { createClient } from '@/lib/supabase/server'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

/** Count of consecutive worked DTR days between (previous off-duty event)
 *  and (leave start). Day-off / leave / AWOL rows break the streak. */
export async function getDutyCountBeforeLeave(
  guardId: string,
  leaveStartDate: string, // YYYY-MM-DD
): Promise<number> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dtr_entries')
    .select('work_date, status')
    .eq('guard_id', guardId)
    .lt('work_date', leaveStartDate)
    .order('work_date', { ascending: false })
    .limit(60) // 60d back is plenty

  if (error) {
    console.error('[rbtd/decision-support] getDutyCountBeforeLeave failed:', error)
    return 0
  }

  if (!data || data.length === 0) return 0

  let count = 0
  for (const row of data as Array<{ work_date: string; status: string }>) {
    // dtr_entries.status is 'present' when the guard actually worked.
    // Anything else (day_off, etc.) breaks the consecutive-worked streak.
    if (row.status === 'present') {
      count++
    } else {
      break
    }
  }
  return count
}

/** Count of acknowledged movements of the SAME leave type in the past 30 days
 *  (exclusive of the current open leave). */
export async function getSameTypeLeaveCount30d(
  guardId: string,
  leaveMovementType: string,
  excludeMovementId: string | null,
): Promise<number> {
  const supabase = await createClient()
  const past30 = addDaysPHT(todayPHT(), -30)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (supabase as any)
    .from('guard_movement_reports')
    .select('id', { count: 'exact', head: true })
    .eq('guard_id', guardId)
    .eq('movement_type', leaveMovementType)
    .eq('review_status', 'acknowledged')
    .gte('effective_date', past30)
  if (excludeMovementId) q = q.neq('id', excludeMovementId)

  const { count, error } = await q
  if (error) {
    console.error('[rbtd/decision-support] getSameTypeLeaveCount30d failed:', error)
    return 0
  }
  return count ?? 0
}

export async function getThirdDayUpdates(parentMovementId: string) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('leave_3rd_day_status')
    .select('id, report_date, condition_update, contacted_by, filed_during_rbtd_review, created_at, attachment_url, submitted_by')
    .eq('parent_movement_id', parentMovementId)
    .order('report_date', { ascending: true })
  return (data ?? []) as Array<{
    id: string; report_date: string; condition_update: string | null;
    contacted_by: string | null; filed_during_rbtd_review: boolean;
    created_at: string; attachment_url: string | null; submitted_by: string | null
  }>
}
