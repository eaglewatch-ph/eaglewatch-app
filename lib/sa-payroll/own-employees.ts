// Every employees.id the signed-in user IS — primary user_id match AND every
// linked_user_ids alias. "Never decide your own payroll" is only as strong as
// this set, so it is read with the SERVICE-ROLE client (RLS can't hide a row)
// and FAILS CLOSED: a query error is { ok: false }, never an empty set.
//
// findEmployeeIdForUser is the wrong tool here: it swallows query errors into
// null, resolves an ambiguous alias to null, and returns ONE id for a person who
// has a primary record plus an alias record.

import { aliasMatchOr } from '@/lib/auth-link'

export type OwnEmployeeIds = { ok: true; ids: Set<string> } | { ok: false }

export const OWN_LOOKUP_ERROR = "Could not confirm this isn't your own payroll — try again."

export async function loadOwnEmployeeIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  userId: string,
): Promise<OwnEmployeeIds> {
  const { data, error } = await client.from('employees').select('id').or(aliasMatchOr(userId))
  if (error) return { ok: false }
  return { ok: true, ids: new Set(((data ?? []) as { id: string }[]).map((r) => r.id)) }
}
