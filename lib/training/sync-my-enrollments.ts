import 'server-only'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { findEmployeeIdForUserRead } from '@/lib/auth'
import { EMPLOYEE_LINK_UNVERIFIED } from '@/lib/auth/employee-link'
import { gate } from '@/lib/rate-limit/wrap'
import { enrollInTargetedCurricula, enrollmentSyncIsFresh, stampEnrollmentSync } from '@/lib/training/enroll'
import { ensureAdminTrainingProfile } from '@/lib/training/office-staff'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

export type SyncResult = { ok: true; synced: boolean } | { ok: false; error: string }

/**
 * Idempotently enroll the CALLER in every curriculum currently targeting them.
 *
 * This is the second trigger for enrollment resolution. Until now it fired only
 * from app/dashboard/training/page.tsx — so an employee newly targeted by a
 * curriculum (e.g. the supervisor track, which targets roster positions) was
 * never enrolled unless they happened to open "My Training". That is the root
 * cause of the 2026-08-17 activation gap, and fixing it here means every future
 * track activates without needing its own backfill.
 *
 * Served by POST /api/training/enrollment-sync (app/api/training/enrollment-sync/
 * route.ts), NOT a Server Action: see that route for why.
 *
 * Acts on the caller only — it takes no employee id, so it cannot be used to
 * enumerate or mutate anyone else. Throttled twice: the caller throttles via
 * localStorage, and this checks employees.training_enrollment_synced_at so a
 * cleared or disabled localStorage cannot turn it into a per-page-load resolver.
 */
export async function syncMyEnrollments(): Promise<SyncResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in.' }

  // Admins hold no operational `employees` row, and the whole training pipeline
  // keys identity on one — so until a training-only office record exists, an
  // admin is unreachable by this sweep AND by the portal. That record used to be
  // created ONLY when the admin personally opened "My Training", which on
  // 2026-08-17 left 7 of 11 admin/manager accounts (both department managers
  // among them) with no training profile at all: the supervisor track was
  // published and targeted, and they could not be enrolled in it because nobody
  // had clicked the sidebar link. Provisioning here is idempotent and no-ops for
  // non-admins, so every admin/manager is picked up by their next dashboard load
  // instead of depending on that one deliberate click.
  // A failed read is "could not verify", never "no employee": that would provision a duplicate office record for an admin (#2196).
  const link = await findEmployeeIdForUserRead(supabase, user.id)
  if (link.readFailed) return { ok: false, error: EMPLOYEE_LINK_UNVERIFIED }
  const employeeId = link.employeeId ?? (await ensureAdminTrainingProfile())
  // Still nothing means a non-admin with no employee record — the normal case
  // for e.g. a client login. Not an error worth surfacing to a background caller.
  if (!employeeId) return { ok: true, synced: false }

  const admin: any = createAdminClient()

  // Server-side throttle FIRST — before the rate-limit gate, so a repeat caller
  // costs one indexed lookup rather than a rate-limit bucket write. Shared with
  // ensureEnrollments (the My Training trigger) so the two cannot drift.
  if (await enrollmentSyncIsFresh(admin, employeeId)) return { ok: true, synced: false }

  const r = await gate('default_server_action', `user:${user.id}`, {
    userId: user.id, resourceType: 'training_enrollment_sync',
  })
  if (!r.allowed) return { ok: true, synced: false }

  const { data: prof } = await supabase.from('profiles').select('roles, status').eq('id', user.id).maybeSingle()
  const isAdmin = isAdminRole(activeRolesOf(prof as { roles: string[] | null; status: string } | null))

  const enrolled = await enrollInTargetedCurricula(admin, employeeId, isAdmin)
  if (!enrolled.ok) return { ok: false, error: enrolled.error }

  await stampEnrollmentSync(admin, employeeId)

  return { ok: true, synced: true }
}
