// lib/training/office-staff.ts
import 'server-only'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { findEmployeeIdForUser, findEmployeeIdForUserRead, getAuthUser, getMyProfile, activeRoles } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { isAdminRole } from '@/lib/roles'
import { buildOfficeStaffInsert, isBenignDuplicateInsertError, type ProfileLite } from '@/lib/training/office-staff-pure'

/**
 * Ensure the signed-in ADMIN has an employee record so the training portal can
 * track them. No-op for non-admins and for admins already linked to any employee
 * (they reuse it). Idempotent + race-safe via the partial unique index on
 * (user_id) where employee_type='office'. Returns the resolved employee id or null.
 */
export async function ensureAdminTrainingProfile(): Promise<string | null> {
  const user = await getAuthUser()
  if (!user) return null

  // Read through the shell's shared profile snapshot — full_name / email /
  // roles are all on it. This function is a no-op for every non-admin, and it
  // runs on every My Training load, so it used to cost a guard a `profiles`
  // round trip purely to discover it had nothing to do.
  const profile = await getMyProfile()
  if (!isAdminRole(activeRoles(profile))) return null

  // A failed employees read must NOT fall through to the insert below: an admin who already has an employee row would get a
  // second, office one (#2196). The caller degrades to its "no profile" notice and the next load tries again.
  const link = await findEmployeeIdForUserRead(await createClient(), user.id)
  if (link.readFailed) return null
  if (link.employeeId) return link.employeeId

  // As the signed-in admin (x-ew-actor): the employee edit history names them (#2746).
  const admin: any = createAdminClientAs(user.id)
  const payload = buildOfficeStaffInsert(user.id, (profile ?? { full_name: null, email: user.email ?? null, roles: [] }) as ProfileLite)
  // Insert and take the new id straight from the write. Returning the freshly
  // written id (rather than re-reading via the caller's cookie client) is what
  // lets the portal render on the admin's FIRST visit: a same-request read of
  // the just-inserted row via the RLS client can lag the service-role write.
  const { data: inserted, error } = await admin.from('employees').insert(payload).select('id').single()
  if (!error && inserted?.id) return inserted.id as string
  if (error && !isBenignDuplicateInsertError(error.message)) {
    // Surface nothing to the user here — portal load must not hard-fail; the
    // caller degrades to the existing "no profile" notice. Log server-side.
    console.error('[ensureAdminTrainingProfile] insert failed', { error })
  }
  // Conflict (a concurrent load won the insert) → re-resolve via the service-role
  // client so we still see the just-committed row the RLS client's read can lag.
  return await findEmployeeIdForUser(admin, user.id)
}
