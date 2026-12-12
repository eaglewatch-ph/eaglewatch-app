// lib/dashboard/auth.ts
// Shared auth helper for dashboard server actions.
//
// `requireAdmin()` returns Promise<void> — it only verifies the role and
// throws/redirects on failure. When we need the authenticated user id
// (for RLS-scoped writes or per-user prefs), use this helper, which:
//   1. enforces the admin role gate
//   2. resolves the authenticated user id via getAuthUser() (local JWT verify,
//      no network round-trip — requireAdmin() already established the caller's
//      identity + role via the DB read, so this is pure id extraction)
//   3. throws on missing user (should be unreachable — requireAdmin() would
//      already have redirected — but kept as a defensive guard)
//
// Mirrors the precedent in lib/auth.ts:65 (getAdminContext) — same shape,
// scoped to dashboard server actions.
import 'server-only'
import { requireAdmin, getAuthUser } from '@/lib/auth'

export async function getAdminUserId(): Promise<string> {
  await requireAdmin()
  const user = await getAuthUser()
  if (!user) {
    throw new Error('Unauthenticated: no session user after admin role check')
  }
  return user.id
}
