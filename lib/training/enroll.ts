import { resolveEnrolledCurriculumIds, resolveAdminCurriculumIds } from '@/lib/training/assignment'
import { TrainingReadError } from '@/lib/training/read-error'

export type EnrollResult = { ok: true; count: number } | { ok: false; error: string }

/** How long a successful enrollment sync suppresses the next one, server-side.
 *  Twelve hours means a newly-targeted employee is enrolled by their next
 *  working-day sign-in at the latest, while the nightly stuck sweep backs it up
 *  for anyone who does not sign in at all. */
export const ENROLLMENT_SYNC_TTL_MS = 12 * 60 * 60 * 1000

/**
 * True when this employee was synced inside the TTL and the caller can skip the
 * whole resolve-and-upsert pass.
 *
 * Shared by BOTH triggers so they cannot drift. `syncMyEnrollments` has always
 * had this durable throttle; `ensureEnrollments` did not, so opening My Training
 * re-resolved every targeted curriculum and re-upserted the enrollment rows on
 * every single page load, in front of the page's own reads.
 *
 * A never-synced employee has no stamp, so a brand-new guard's first visit is
 * never suppressed.
 */
export async function enrollmentSyncIsFresh(admin: any, employeeId: string): Promise<boolean> {
  const { data } = await admin
    .from('employees')
    .select('training_enrollment_synced_at')
    .eq('id', employeeId)
    .maybeSingle()
  const stamp = data?.training_enrollment_synced_at
  const last = stamp ? Date.parse(stamp as string) : 0
  return Number.isFinite(last) && last > 0 && Date.now() - last < ENROLLMENT_SYNC_TTL_MS
}

/** Stamp AFTER a successful upsert so a failed write retries on the next load
 *  rather than being suppressed for the TTL (at-least-once, matching the stuck
 *  sweep's fire-then-stamp ordering). */
export async function stampEnrollmentSync(admin: any, employeeId: string): Promise<void> {
  await admin
    .from('employees')
    .update({ training_enrollment_synced_at: new Date().toISOString() })
    .eq('id', employeeId)
}

/**
 * Resolve every curriculum currently targeting this employee and upsert the
 * missing `training_enrollments` rows. Idempotent, and never deletes — a
 * transfer simply stops ensuring the old track.
 *
 * Shared by the two triggers so they cannot drift:
 *  - `ensureEnrollments` (app/dashboard/training/actions.ts) — opening My Training.
 *  - `syncMyEnrollments` (lib/training/sync-my-enrollments.ts, via POST
 *    /api/training/enrollment-sync) — any
 *    dashboard load, throttled. This is the one that closes the activation gap:
 *    until it existed, a newly-targeted employee who never opened My Training
 *    was never enrolled.
 *
 * Admins take ALL trainings; everyone else takes their targeted set.
 */
export async function enrollInTargetedCurricula(
  admin: any,
  employeeId: string,
  isAdmin: boolean,
): Promise<EnrollResult> {
  let curriculumIds: string[]
  try {
    curriculumIds = isAdmin
      ? await resolveAdminCurriculumIds(admin)
      : await resolveEnrolledCurriculumIds(admin, employeeId)
  } catch (e) {
    // A short read must not look like "nothing to enroll": callers stamp the sync
    // as fresh on ok, which would hide the missing tracks for the TTL.
    if (e instanceof TrainingReadError) return { ok: false, error: "Couldn't read your training tracks. Try again." }
    throw e
  }
  if (curriculumIds.length === 0) return { ok: true, count: 0 }
  const { error } = await admin.from('training_enrollments').upsert(
    curriculumIds.map((curriculum_id) => ({ employee_id: employeeId, curriculum_id })),
    { onConflict: 'employee_id,curriculum_id', ignoreDuplicates: true },
  )
  if (error) return { ok: false, error: error.message }
  return { ok: true, count: curriculumIds.length }
}
