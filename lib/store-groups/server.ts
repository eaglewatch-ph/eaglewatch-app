import 'server-only'
import { canEditSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { canEditGroups } from './can-edit'

export async function resolveCanEditGroups(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  i: { isAdmin: boolean; isSa: boolean; adminAccess: AdminAccess | null; clientId: string | null },
): Promise<boolean> {
  let saClientIds: string[] = []
  if (!i.isAdmin && i.isSa && i.clientId) {
    // The exact DB predicate (granted to authenticated) — no TS re-derivation.
    const { data, error } = await supabase.rpc('sa_supervised_client_ids')
    if (error) {
      console.warn('[store-groups] sa_supervised_client_ids failed; hiding edit controls', { error })
      return false
    }
    saClientIds = (data ?? []) as string[]
  }
  return canEditGroups({
    isAdmin: i.isAdmin,
    isSa: i.isSa,
    canEditMasterLists: i.isAdmin ? canEditSection(i.adminAccess, 'master-lists') : false,
    saClientIds,
    clientId: i.clientId,
  })
}
