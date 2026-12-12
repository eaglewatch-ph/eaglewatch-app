import type { SupabaseClient } from '@supabase/supabase-js'
import { isAdminRole } from '@/lib/roles'

/**
 * The detachments whose deviation rows this viewer may WRITE to (reason / For Discipline / Approve): the same set the
 * `record_deviation_action` RPC enforces (admin tier, or `viewer_scope_detachment_ids()` = own sites + head-client sites).
 * The Non-compliance tables still SHOW whatever the read scope returns; this only decides which rows get the Action menu.
 *
 * `null` = every detachment (the admin tier). A failed lookup returns `[]`: fail closed, no menus (the RPC would refuse anyway).
 * Both report pages call this ONCE per render and hand the result to NonComplianceDashboard.
 */
export async function loadWritableDetachmentIds(
  supabase: SupabaseClient,
  roles: string[],
): Promise<string[] | null> {
  if (isAdminRole(roles)) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('viewer_scope_detachment_ids')
    if (error) {
      console.error('[noncompliance] writable-scope lookup failed', { code: error.code })
      return []
    }
    return Array.isArray(data) ? data.filter((d: unknown): d is string => typeof d === 'string') : []
  } catch (error) {
    console.error('[noncompliance] writable-scope lookup threw', { error })
    return []
  }
}
