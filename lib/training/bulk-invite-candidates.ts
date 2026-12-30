import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { EMPLOYEE_IN_PROCESS_STATUSES } from '@/lib/employee-statuses'
import { loadTargetingUniverse, type TargetingEmployee } from '@/lib/training/targeting-bulk'
import {
  isPlaceholderEmail,
  needsAdminLink,
  BULK_INVITE_COHORT_DEFAULT,
  type BulkCandidate,
  type BulkInviteCohort,
  type BulkInviteCounts,
} from '@/lib/training/bulk-invite'

export interface BulkInviteCandidateResult {
  cohort: BulkInviteCohort
  candidates: BulkCandidate[]
  /** size of EVERY cohort, so the dialog can show what the current one hides */
  counts: BulkInviteCounts
}

/** Un-provisioned = no linked auth user at all. This replaces the old
 *  "not enrolled" test, which stopped meaning "has no account" once the stuck
 *  sweep began backfilling enrollment rows for people who have never signed in. */
const unprovisioned = (e: TargetingEmployee) => e.userIds.length === 0

/**
 * Candidates for the bulk invite drive, scoped to one cohort. The pool is
 * every active-workforce employee (all statuses except the 5 permanent-out
 * ones — the user's canonical "active" definition, which includes the
 * in-process tier, applied inside loadTargetingUniverse) who
 *   - has NO portal account (no user_id and no linked_user_ids), and
 *   - has no live (unconsumed, unexpired) invite.
 * Placeholder @eaglewatch.com.ph addresses are stripped to null so the dialog
 * shows those guards as "needs an email" instead of silently inviting a fake
 * inbox.
 */
export async function getBulkInviteCandidates(
  cohort: BulkInviteCohort = BULK_INVITE_COHORT_DEFAULT,
): Promise<BulkInviteCandidateResult> {
  const admin = createAdminClient()
  const universe = await loadTargetingUniverse(admin)

  const defaultCurriculumId = universe.curricula.find((c) => c.isDefault)?.id ?? null
  const nameById = new Map(universe.curricula.map((c) => [c.id, c.name]))

  // Non-default targeted tracks are what make someone "assigned" — the default
  // curriculum targets literally everyone, so counting it would collapse this
  // cohort into all_unprovisioned.
  const nonDefaultTracks = (e: TargetingEmployee): string[] =>
    (universe.targeted.get(e.employeeId) ?? [])
      .filter((id) => id !== defaultCurriculumId)
      .map((id) => nameById.get(id))
      .filter((n): n is string => !!n)

  const pool = universe.employees.filter(unprovisioned)

  const inCohort = (e: TargetingEmployee, c: BulkInviteCohort): boolean => {
    if (c === 'all_unprovisioned') return true
    if (c === 'in_process') return (EMPLOYEE_IN_PROCESS_STATUSES as readonly string[]).includes(e.status)
    return nonDefaultTracks(e).length > 0
  }

  const counts: BulkInviteCounts = {
    assigned_track: pool.filter((e) => inCohort(e, 'assigned_track')).length,
    in_process: pool.filter((e) => inCohort(e, 'in_process')).length,
    all_unprovisioned: pool.length,
  }

  const selected = pool.filter((e) => inCohort(e, cohort))
  const ids = selected.map((e) => e.employeeId)
  if (ids.length === 0) return { cohort, candidates: [], counts }

  const nowIso = new Date().toISOString()
  // A lost read throws: read as "no live invites" it would list already-invited people again.
  const inv = await selectAllInChunks<any>(ids, (chunk) =>
    (admin as any)
      .from('training_invites')
      .select('employee_id, consumed_at, expires_at')
      .in('employee_id', chunk),
  )
  const liveInvited = new Set<string>(
    inv
      .filter((r: any) => !r.consumed_at && r.expires_at > nowIso)
      .map((r: any) => r.employee_id as string),
  )

  const candidates: BulkCandidate[] = selected
    .filter((e) => !liveInvited.has(e.employeeId))
    .map((e) => ({
      employeeId: e.employeeId,
      fullName: e.fullName,
      guardCode: e.guardCode,
      email: isPlaceholderEmail(e.email) ? null : e.email,
      status: e.status || 'unknown',
      detachmentName: e.detachmentName,
      clientName: e.clientName,
      positions: e.positions,
      trackNames: nonDefaultTracks(e),
      adminLink: needsAdminLink(e.employeeType),
    }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName))

  return { cohort, candidates, counts }
}
