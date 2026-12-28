'use server'

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { sanitizeNextPath } from '@/lib/safe-redirect'

// Server-side sign-out so we can reliably log the event before clearing
// the session. Called from <form action={signOutAction}> in the SignOutButton.
// authz-ok: self-scoped — acts only on the caller's own session cookie via
// supabase.auth.signOut(); it takes no id parameter at all. The optional `next` form field only chooses where the
// next sign-in returns, and is confined to a /dashboard path (sanitizeNextPath).
export async function signOutAction(formData?: FormData): Promise<void> {
  // Log first — once we sign out, getUser() returns null and the audit
  // row would be 'anonymous' instead of the actual signing-out user.
  await logAuditEvent({ action: AUDIT_ACTIONS.staff.signout, resourceType: 'auth' })

  const supabase = await createClient({ allowSessionClear: true })
  // A deliberate sign-out must really clear the cookies, even inside a server action (#2034).
  await supabase.auth.signOut()

  const raw = formData?.get('next')
  const next = sanitizeNextPath(typeof raw === 'string' ? raw : null)
  redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login')
}
