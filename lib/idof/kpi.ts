// lib/idof/kpi.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

export type IdofKpis = {
  total: number
  permanent: number
  temporary: number
  historical: number
  flagged: number
  missingPaperTrail: number
  pendingApproval: number
}

async function count(build: (q: any) => any): Promise<number> {
  const admin = createAdminClient()
  const { count } = await build((admin as any).from('idof_entries').select('id', { count: 'exact', head: true }))
  return count ?? 0
}

// Pending augmentation_reports have NO idof_entries row yet (the ledger row
// only materializes on approval) — counted from augmentation_reports
// directly, never idof_entries. This count feeds an awareness-only KPI card;
// it must never be added into any of the idof_entries counts above.
async function pendingAugmentationCount(): Promise<number> {
  const admin = createAdminClient()
  const { count } = await (admin as any)
    .from('augmentation_reports')
    .select('id', { count: 'exact', head: true })
    .eq('review_status', 'pending')
  return count ?? 0
}

export async function loadIdofKpis(): Promise<IdofKpis> {
  const [total, permanent, temporary, historical, flagged, missingPaperTrail, pendingApproval] = await Promise.all([
    count((q) => q),
    count((q) => q.eq('post_type', 'permanent')),
    count((q) => q.eq('post_type', 'temporary')),
    count((q) => q.not('import_source', 'is', null)),
    count((q) => q.not('flag_missing_data_reason', 'is', null)),
    count((q) => q.or('reported_by.is.null,received_by.is.null,accounting_confirmed_at.is.null')),
    pendingAugmentationCount(),
  ])
  return { total, permanent, temporary, historical, flagged, missingPaperTrail, pendingApproval }
}
