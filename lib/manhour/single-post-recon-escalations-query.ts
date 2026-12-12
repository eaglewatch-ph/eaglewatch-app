// lib/manhour/single-post-recon-escalations-query.ts — read filed single-post cases
// (service-role admin client). The escalations table is service-role only.
import type { SupabaseClient } from '@supabase/supabase-js'

export type FiledCase = {
  id: string
  guard_id: string
  flag_code: string
  period_start: string
  work_dates: string[]
  ias_id: string | null
  blotter_case_no: string | null
  filed_at: string
}

/** Filed cases for a detachment in a given period (the "Filed this period" strip + filedMap). */
export async function fetchSinglePostEscalations(
  admin: SupabaseClient,
  detachmentId: string,
  periodStart: string,
): Promise<FiledCase[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from('single_post_recon_escalations')
    .select('id, guard_id, flag_code, period_start, work_dates, ias_id, blotter_case_no, filed_at')
    .eq('detachment_id', detachmentId)
    .eq('period_start', periodStart)
    .order('filed_at', { ascending: false })
  if (error) throw new Error(`single-post escalations: ${error.message}`)
  return (data ?? []) as FiledCase[]
}

/** Count of cases filed for the current period (compliance KPI). */
export async function countSinglePostCasesFiled(
  admin: SupabaseClient,
  periodStart: string,
): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count } = await (admin as any)
    .from('single_post_recon_escalations')
    .select('id', { count: 'exact', head: true })
    .eq('period_start', periodStart)
  return count ?? 0
}
