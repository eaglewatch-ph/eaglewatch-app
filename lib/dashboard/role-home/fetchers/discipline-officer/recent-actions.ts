import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

/** Count of IAS actions recorded (DO signed) in the last `days` days — throughput. */
export async function getRecentActionsCount(days = 7): Promise<number> {
  const sb = createAdminClient() as any
  const since = addDaysPHT(getRequestTodayPHT(), -days)
  const { count } = await sb
    .from('ias_records')
    .select('id', { count: 'exact', head: true })
    .not('action_taken', 'is', null)
    .gte('discipline_officer_signed_at', since)
    .is('voided_at', null)
  return count ?? 0
}
