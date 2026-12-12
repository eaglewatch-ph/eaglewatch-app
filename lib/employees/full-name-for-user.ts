// lib/employees/full-name-for-user.ts
//
// The display name of the employee a login belongs to, matched by user_id OR linked_user_ids (a second login of
// the same person). Name resolution only: null means "unknown, use a fallback" and grants nothing. The pick rule
// (primary login wins, lone alias used, ambiguous = null) lives in employeeForUser; an unreadable lookup is null
// (logged), never a guess.
import { employeeForUser } from '@/lib/employees/employee-for-user'

export async function employeeFullNameForUser(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<string | null> {
  const { row, error } = await employeeForUser<{ full_name: string | null }>(supabase, userId, 'name')
  if (error) {
    console.error('[employee-name] lookup failed; using fallback name', error)
    return null
  }
  return row?.full_name ?? null
}
