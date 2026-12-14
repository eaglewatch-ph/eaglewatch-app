// app/dashboard/admin/human-resources/employees/[id]/appraisals/queries.ts
import { createClient } from '@/lib/supabase/server'
import { readFailed } from '../read-status'

export type Appraisal = {
  id: string
  period_start: string
  period_end: string
  appraiser_name: string | null
  overall_rating: number | null
  criteria_scores: Record<string, number>
  strengths: string | null
  areas_for_improvement: string | null
  recommendation: string | null
  attachment_path: string | null
  acknowledged_at: string | null
  created_by_name: string
}

/** `null` = the read failed (the tab shows an alert instead of a list); `[]` is a real "none on file". */
export async function listAppraisals(employeeId: string): Promise<Appraisal[] | null> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('employee_appraisals')
    .select(`
      id, period_start, period_end, appraiser_name, overall_rating, criteria_scores,
      strengths, areas_for_improvement, recommendation, attachment_url, acknowledged_at,
      creator:profiles!created_by(full_name)
    `)
    .eq('employee_id', employeeId)
    .order('period_end', { ascending: false })
  if (readFailed(res) || !res.data) return null
  return (res.data as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    period_start: String(r.period_start),
    period_end: String(r.period_end),
    appraiser_name: r.appraiser_name ? String(r.appraiser_name) : null,
    overall_rating: r.overall_rating != null ? Number(r.overall_rating) : null,
    criteria_scores: (r.criteria_scores as Record<string, number> | null) ?? {},
    strengths: r.strengths ? String(r.strengths) : null,
    areas_for_improvement: r.areas_for_improvement ? String(r.areas_for_improvement) : null,
    recommendation: r.recommendation ? String(r.recommendation) : null,
    attachment_path: r.attachment_url ? String(r.attachment_url) : null,
    acknowledged_at: r.acknowledged_at ? String(r.acknowledged_at) : null,
    created_by_name: (r.creator as { full_name?: string } | null)?.full_name ?? '—',
  }))
}
