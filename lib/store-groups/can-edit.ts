export type CanEditGroupsInput = {
  /** Admin tier (requireSaOrAdmin().isAdmin, or isAdminRole(roles)). */
  isAdmin: boolean
  isSa: boolean
  /** canEditSection(adminAccess, 'master-lists') — only meaningful for admins. */
  canEditMasterLists: boolean
  /** sa_supervised_client_ids() for this user. */
  saClientIds: readonly string[]
  clientId: string | null
}

/**
 * Who sees group edit controls (spec §7.1): the same predicate the RPC enforces
 * (can_edit_store_groups — SQL, still keyed on the literal 'admin' role until the RLS
 * admin-tier batch; out of scope here, equal meanwhile via profiles_elevated_implies_admin)
 * plus the app's section gate for admins. An admin is
 * judged as an admin even when they also hold 'sa' — the server action's
 * requireSectionEdit('master-lists') would refuse a restricted admin anyway.
 * Supervisors are never in it, even where they can reach the page.
 */
export function canEditGroups(i: CanEditGroupsInput): boolean {
  if (!i.clientId) return false
  if (i.isAdmin) return i.canEditMasterLists
  return i.isSa && i.saClientIds.includes(i.clientId)
}
