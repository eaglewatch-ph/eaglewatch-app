// lib/auth/end-session.ts
// The body of a deliberate sign-out, shared by signOutAction and POST /auth/signout (#716). Each caller decides what to
// answer: the returned `error` is set when the auth service did not end the session.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'

export async function endOwnSession(): Promise<{ error: Error | null }> {
  // Log first — once we sign out, getUser() returns null and the audit
  // row would be 'anonymous' instead of the actual signing-out user.
  await logAuditEvent({ action: AUDIT_ACTIONS.staff.signout, resourceType: 'auth' })

  const supabase = await createClient({ allowSessionClear: true })
  // A deliberate sign-out must really clear the cookies, even inside a server action (#2034).
  return supabase.auth.signOut()
}
