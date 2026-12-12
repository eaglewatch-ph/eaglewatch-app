// lib/uir/supervisor-only-redirect.ts
//
// The SA UIR pages (queue, approved, compliance) are SA / admin pages: requireSaOrAdmin throws for an account that holds only the
// supervisor role, which reached the error screen. A supervisor-only account goes to its own portal instead (the redirect
// lib/dar-scope.ts uses for a supervisor without authority). This is a courtesy for the page render ONLY: every action keeps
// calling requireSaOrAdmin and refuses, so the gate itself is unchanged.
import 'server-only'
import { redirect } from 'next/navigation'
import { getMyActiveRoles } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'

export const SUPERVISOR_HOME = '/dashboard/supervisors-portal'

/** True for an account whose acting roles include supervisor but neither sa nor the admin tier. */
export function isSupervisorOnly(roles: readonly string[]): boolean {
  return roles.includes('supervisor') && !roles.includes('sa') && !isAdminRole(roles)
}

/** Call BEFORE requireSaOrAdmin on an SA UIR page. */
export async function redirectSupervisorOnly(): Promise<void> {
  if (isSupervisorOnly(await getMyActiveRoles())) redirect(SUPERVISOR_HOME)
}
