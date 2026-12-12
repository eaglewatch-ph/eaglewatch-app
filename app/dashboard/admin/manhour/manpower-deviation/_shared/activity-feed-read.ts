// app/dashboard/admin/manhour/manpower-deviation/_shared/activity-feed-read.ts
//
// Server-only read of the audit_log rows behind the "recent activity" feed on
// the ?type=all dashboard. Separate from activity-feed-collapse.ts (a pure,
// client-importable module) because it imports the service-role client.
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

export type ActivityAuditRow = {
  id: string
  actor_id: string | null
  action: string | null
  resource_type: string
  resource_id: string
  created_at: string
}

// Since migration 20261224100400_audit_impersonation_deny_all the session
// client is refused every audit_log SELECT, so this read uses the admin
// client. The caller (the page) has already gated the viewer.
//
// Scoping stays with the page, and must run BEFORE any actor name or row
// field reaches render. Admin-tier viewers get the latest 10 unfiltered.
// Everyone else is read only for `resourceIds`: the candidate rows the page
// resolved with the SESSION client, limited to the viewer's own detachments
// (most recently reviewed / audit-approved first). Filtering at the database
// matters: taking the latest 30 agency-wide and filtering afterwards lost an
// SA's rows whenever 30+ newer rows belonged to other detachments (#2504).
// The page still keeps only rows whose session-client enrichment resolves to an
// accessible detachment (fail-closed, defence in depth) and slices to 10.
//
// Returns [] when there is no service-role key, the read fails, or a
// non-admin viewer has no candidate resource ids (no audit_log query is made).
export async function readDeviationActivityRows(
  { isAdminTier, actions, resourceIds }: { isAdminTier: boolean; actions: string[]; resourceIds?: string[] },
): Promise<ActivityAuditRow[]> {
  if (!hasAdminClient()) return []
  if (!isAdminTier && !resourceIds?.length) return []
  let query = createAdminClient()
    .from('audit_log')
    .select('id, actor_id, action, resource_type, resource_id, created_at')
    .in('action', actions)
  // wide-scope-ok: resourceIds is a small bounded candidate list (the page caps it at ~90), not a detachment set
  if (!isAdminTier) query = query.in('resource_id', resourceIds!)
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(isAdminTier ? 10 : 30)
  if (error) {
    console.warn('[manpower-deviation] activity feed unavailable')
    return []
  }
  return (data ?? []) as ActivityAuditRow[]
}
