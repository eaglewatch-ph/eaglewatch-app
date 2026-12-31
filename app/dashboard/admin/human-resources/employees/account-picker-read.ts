import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient } from '@/lib/supabase/admin'

export type AccountPickerProfile = { id: string; email: string; full_name: string | null }
type LinkedRow = { user_id: string | null; linked_user_ids: string[] | null }

// Minimal shape of the session client: a table name in, a chainable query out (fetchAllRows adds order + range itself).
type Reader = { from: (table: string) => { select: (cols: string) => any } } // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Every profile (paged past the 1,000-row cap: email order, id as the tiebreak) and every employee row that carries a login,
 * for the form's "Link existing account" picker. The accounts are read by the server (callers gate with requireAdmin() first);
 * the employee rows are read with the client passed in.
 *
 * A failed read of either list is `{ failed: true }` with empty lists, never a short list: a picker that silently offers
 * accounts already linked elsewhere (or none at all) looks like "nothing to pick".
 */
export async function readAccountPicker(
  supabase: Reader,
): Promise<{ profiles: AccountPickerProfile[]; linkedRows: LinkedRow[]; failed: boolean }> {
  try {
    const [profiles, linkedRows] = await Promise.all([
      fetchAllRows<AccountPickerProfile>(() => createAdminClient().from('profiles').select('id, email, full_name').order('email')),
      fetchAllRows<LinkedRow>(() => supabase.from('employees').select('id, user_id, linked_user_ids').or('user_id.not.is.null,linked_user_ids.neq.{}')),
    ])
    return { profiles, linkedRows, failed: false }
  } catch {
    // Constant text only (h14): the read error carries database text.
    console.error('[employee-form] account list read failed')
    return { profiles: [], linkedRows: [], failed: true }
  }
}

/** The profiles not linked to ANOTHER employee as primary or alias. `ownIds` are this employee's own logins (edit mode): never excluded from their own picker. */
export function availableAccounts(
  profiles: AccountPickerProfile[],
  linkedRows: LinkedRow[],
  ownIds: ReadonlySet<string> = new Set(),
): AccountPickerProfile[] {
  const linkedIds = new Set<string>()
  for (const r of linkedRows) {
    if (r.user_id && !ownIds.has(r.user_id)) linkedIds.add(r.user_id)
    for (const a of r.linked_user_ids ?? []) if (a && !ownIds.has(a)) linkedIds.add(a)
  }
  return profiles.filter((p) => !linkedIds.has(p.id))
}
