'use server'

import { redirect } from 'next/navigation'
import { endOwnSession } from '@/lib/auth/end-session'
import { sanitizeNextPath } from '@/lib/safe-redirect'

// Server-side sign-out so we can reliably log the event before clearing
// the session. Called from <form action={signOutAction}> in the SignOutButton.
// authz-ok: self-scoped — acts only on the caller's own session cookie via
// supabase.auth.signOut(); it takes no id parameter at all. The optional `next` form field only chooses where the
// next sign-in returns, and is confined to a /dashboard path (sanitizeNextPath).
export async function signOutAction(formData?: FormData): Promise<void> {
  await endOwnSession()

  const raw = formData?.get('next')
  const next = sanitizeNextPath(typeof raw === 'string' ? raw : null)
  redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login')
}
