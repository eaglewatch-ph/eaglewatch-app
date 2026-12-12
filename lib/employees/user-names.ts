// lib/employees/user-names.ts
//
// Batch-resolve auth-user ids to display names via `employees.user_id`.
//
// Extracted from the doc201 renewals queue (which needed it for submitters,
// then deciders) so the supervisors-portal reader can name the deciding admin
// with the same semantics. Matches the pattern established in
// app/dashboard/supervisors-portal/dmc/page.tsx: `selectInChunks` for the
// PostgREST `.in()` URL-length limit, `full_name ?? ''` on write,
// `get(id) ?? null` on read.
//
// Known limitation, replicated deliberately rather than "fixed" here: this
// matches ONLY `employees.user_id`, not `linked_user_ids[]` — a staff member
// acting from a linked alternate account resolves to whichever employee row
// owns `user_id`, or to null. Changing that is an app-wide decision (see the
// aliasMatchOr resolver used by the report surfaces), not a local one.

import { selectInChunks } from '@/lib/supabase/chunked-in'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolveUserNames(supabase: any, userIds: (string | null | undefined)[]): Promise<Map<string, string>> {
  const nameByUserId = new Map<string, string>()
  const ids = [...new Set(userIds.filter((v): v is string => !!v))]
  if (ids.length === 0) return nameByUserId
  const rows = await selectInChunks<{ user_id: string; full_name: string | null }>(ids, (chunk) =>
    supabase
      .from('employees')
      .select('user_id, full_name')
      .in('user_id', chunk))
  for (const r of rows) {
    if (r.user_id) nameByUserId.set(r.user_id, r.full_name ?? '')
  }
  return nameByUserId
}
