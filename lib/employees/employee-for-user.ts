// lib/employees/employee-for-user.ts
//
// THE rule for "which employee row is this login", matched by user_id OR linked_user_ids (a second login of
// the same person). Nothing makes a linked uuid unique across employees, so the lookup must NOT use
// .single()/.maybeSingle(): PostgREST errors on >1 row and a caller reading that as "no row" would lock out
// (or, with .limit(1), pick the WRONG person). Instead fetch every match and pick: the primary user_id row
// wins; else a lone alias row; else (two or more alias rows) ambiguous = null, never a guess. Same rule as
// pickEmployeeId in lib/auth.ts and employeeFullNameForUser.
import { aliasMatchOr } from '@/lib/auth-link'

/** The pick rule over rows that carry `user_id`: primary login first (in the given order), else a lone alias row, else null. */
export function pickPrimaryOrLoneAlias<T extends { user_id: string | null }>(rows: readonly T[], userId: string): T | null {
  const primary = rows.find((r) => r.user_id === userId)
  if (primary) return primary
  const linked = rows.filter((r) => r.user_id !== userId)
  return linked.length === 1 ? linked[0] : null
}

export type EmployeeForUserOpts = {
  /** employee_type filter(s); omit for any type. */
  types?: readonly string[]
  /** Row order applied before the pick (ties among primary rows go to the first). */
  order?: { column: string; ascending?: boolean }
}

/** The column sets callers may ask for. Each is a literal `select(...)` so `lint:employee-columns` can check it
 * against the authenticated column grant; add a shape here rather than passing a column string. */
export type EmployeeForUserShape = 'id' | 'name' | 'identity' | 'position'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function selectShape(supabase: any, shape: EmployeeForUserShape) {
  switch (shape) {
    case 'id': return supabase.from('employees').select('user_id, id')
    case 'name': return supabase.from('employees').select('user_id, full_name')
    case 'position': return supabase.from('employees').select('user_id, id, position')
    case 'identity': return supabase.from('employees').select('user_id, id, employee_type, detachment_id, shift, guard_code, full_name, detachments!detachment_id(name)')
  }
}

/**
 * `row` is null for no match, an ambiguous alias, or a failed read; `error` is the Supabase error (null otherwise),
 * so a caller can tell "no employee" (empty scope) from "the read failed" (its own policy: log, or fatal).
 * Every shape includes `user_id` (the primary-vs-alias pick needs it).
 */
export async function employeeForUser<T extends object>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  shape: EmployeeForUserShape,
  opts: EmployeeForUserOpts = {},
): Promise<{ row: (T & { user_id: string | null }) | null; error: { message?: string; code?: string } | null }> {
  let q = selectShape(supabase, shape).or(aliasMatchOr(userId))
  if (opts.types?.length) q = opts.types.length === 1 ? q.eq('employee_type', opts.types[0]) : q.in('employee_type', [...opts.types])
  if (opts.order) q = q.order(opts.order.column, { ascending: opts.order.ascending ?? true })
  const { data, error, status } = await q
  if (error) return { row: null, error }
  // No answer at all ({ data: null, error: null, status: 0 }) is a failed read, not "no row".
  if (status === 0) return { row: null, error: { code: 'NO_RESPONSE' } }
  return { row: pickPrimaryOrLoneAlias((data ?? []) as (T & { user_id: string | null })[], userId), error: null }
}
