// lib/employees/login-employee-names.ts
//
// Batch-resolve auth-user ids ("logins") to the EMPLOYEE name, alias-aware: a second Google login linked to an employee
// lives in employees.linked_user_ids[], so a lookup by user_id alone names that person by a profile name or an email.
// Rule: a login's OWN employee row (user_id === login) always beats a row that merely lists it as an alias; among alias rows the
// first wins (display only, so no ambiguity handling - for AUTHORISATION use pickPrimaryOrLoneAlias in employee-for-user.ts).
// Shared by the Shift-time changes loader and the post-proposals list. Throws on a failed chunk (selectAllInChunks): a short
// result must never read as "no name". lint:employee-columns: both selects stay literals.
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type LoginEmployeeRow = { full_name: string | null; user_id: string | null; linked_user_ids: string[] | null }

export function buildLoginEmployeeNames(
  byUserId: readonly LoginEmployeeRow[],
  byLinkedId: readonly LoginEmployeeRow[],
): Map<string, string> {
  const names = new Map<string, string>()
  for (const e of byUserId) {
    if (e.full_name && e.user_id && !names.has(e.user_id)) names.set(e.user_id, e.full_name)
  }
  for (const e of [...byUserId, ...byLinkedId]) {
    if (!e.full_name) continue
    for (const uid of [e.user_id, ...(e.linked_user_ids ?? [])]) {
      if (uid && !names.has(uid)) names.set(uid, e.full_name)
    }
  }
  return names
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function employeeNamesByLogin(supabase: any, loginIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(loginIds.filter(Boolean))]
  if (ids.length === 0) return new Map()
  const [byUserId, byLinkedId] = await Promise.all([
    selectAllInChunks<LoginEmployeeRow>(ids, (chunk) =>
      supabase.from('employees').select('id, full_name, user_id, linked_user_ids').in('user_id', chunk),
    ),
    // A second Google login linked to an employee lives in linked_user_ids[].
    selectAllInChunks<LoginEmployeeRow>(ids, (chunk) =>
      supabase.from('employees').select('id, full_name, user_id, linked_user_ids').overlaps('linked_user_ids', chunk),
    ),
  ])
  return buildLoginEmployeeNames(byUserId, byLinkedId)
}
