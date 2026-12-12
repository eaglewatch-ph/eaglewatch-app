// Who may open an SA inspection detail page (McDonald's / Planet Sports, SP and
// DET). Mirrors the tables' SELECT policies (20261002090000): the submitter, the
// SA the inspection is filed under — via their primary OR a linked login — or an
// admin / supervisor. The pages read under the caller's session, so RLS already
// hides other rows; this is the page-level half, so a policy change (or a future
// switch to the service-role client) cannot silently open these pages to every
// signed-in account, and so the Planet Sports tables — whose policies are TO
// public with no is_active_user() wrapper — still get an explicit check.
//
// This helper is shared by all four detail pages and still admits a bare
// supervisor. All four pages (McDonald's SP, Planet Sports SP + DET, generic
// Other-Detachments DET) add `canOpenSoundoffInspection` at their own call site
// (owner decision 2026-10-06), so a supervisor who is not also an SA never gets
// that far. The `supervisor` entry below stays live: every real SA profile
// carries it, which is what lets an SA open any report.

import { findEmployeeIdForUser } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'

export async function canViewSaInspection(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  roles: readonly string[] | null | undefined,
  record: { submitted_by?: string | null; sa_id?: string | null },
): Promise<boolean> {
  // Admin tier (explicit, not via the write-time-injected 'admin' role) or a supervisor.
  if (isAdminRole(roles) || (roles ?? []).includes('supervisor')) return true
  if (record.submitted_by && record.submitted_by === userId) return true
  if (!record.sa_id) return false
  const ownEmployeeId = await findEmployeeIdForUser(supabase, userId)
  return ownEmployeeId !== null && ownEmployeeId === record.sa_id
}
