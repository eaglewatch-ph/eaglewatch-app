'use server'

// ⚠️ Files REAL assignment_order movements (flips employees.status→on_duty) via submitMovement.
// RBAC + rate-limit enforced inside submitMovement.
// Live execution is the owner's hands-on step — this action must NOT be called
// from any automated script or cron. It is called only by the admin UI after
// the owner reviews the confirm dialog and clicks "File N Assignment Orders".

import { normalizeLicenceReason } from '@/lib/movements/licence-gate'
import { submitMovement } from '@/lib/movements/submit'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { todayPHT } from '@/lib/datetime/pht'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'
import {
  buildMarkReturnedPayload,
  partitionMarkReturnTargets,
  type MarkReturnTarget,
  type MarkReturnGuardResult,
} from './mark-returned'

type BulkMarkReturnedResult =
  | { ok: true; results: MarkReturnGuardResult[] }
  | { ok: false; error: string }

/**
 * Bulk-file an assignment_order for each selected status-only guard, returning
 * them to on_duty at their recorded detachment.
 *
 * Processing is sequential (not parallel) because submitMovement is
 * rate-limited at 300/hr per user — parallelism would burn the limit fast for
 * large cohorts and offers no user-visible speed benefit for the ≤70 count.
 *
 * Targets with no detachmentId are pre-screened out by
 * partitionMarkReturnTargets and recorded as skipped (ok:false) without
 * calling submitMovement — they never had a detachment to deploy to.
 */
export async function bulkMarkReturned(
  targets: MarkReturnTarget[],
  /** ONE batch-level reason from a Deployment editor, sent ONLY when re-filing the guards the licence block refused (the database decides per guard). */
  licenceOverrideReason?: string,
): Promise<BulkMarkReturnedResult> {
  // submitMovement below only reaches requireSectionEdit('deployment'), which
  // narrows admins by classification and passes every non-admin through
  // (lib/admin-rbac/require.ts:33) — so without this, any signed-in guard could
  // mark arbitrary out-guards as returned to duty in bulk.
  await requireAdmin()
  // submitMovement (called per-row below) already re-checks
  // requireSectionEdit('deployment') internally, but that's an imported
  // helper the static authz checker can't see across the file boundary —
  // asserted again here explicitly. Additive on top of requireAdmin(), not a
  // replacement (see the comment above for why the role gate is load-bearing).
  // 'deployment' — this action is reached only from the admin tracker UI
  // under /dashboard/admin/deployment/guard-movement/tracker.
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (targets.length === 0) {
    return { ok: false, error: 'No guards selected.' }
  }

  const today = todayPHT()
  const { fileable, skipped } = partitionMarkReturnTargets(targets)

  const results: MarkReturnGuardResult[] = []

  // Pre-record skipped (no detachment) guards as failures.
  for (const t of skipped) {
    results.push({ guardId: t.guardId, ok: false, error: 'No detachment on record' })
  }

  // One batch training-eligibility lookup for the whole selection — submitMovement
  // would otherwise re-query settings + enrollments once per guard.
  let trainingWarnings: Map<string, AssignmentTrainingWarning> | undefined
  try {
    const { getAssignmentTrainingWarnings } = await import('@/lib/training/retro-admin')
    trainingWarnings = await getAssignmentTrainingWarnings(fileable.map((t) => t.guardId))
  } catch (e) {
    console.error('[mark-returned] batch training-eligibility lookup failed (filing continues):', e)
  }

  // Sequential: one submitMovement call per fileable guard.
  for (const t of fileable) {
    const payload = buildMarkReturnedPayload(t, today)
    const fd = new FormData()
    fd.set('movementType', payload.movementType)
    fd.set('guardId', payload.guardId)
    fd.set('detachmentId', payload.detachmentId)
    fd.set('effectiveDate', payload.effectiveDate)

    try {
      // revalidate:false / no revalidatePath — the tracker caller router.refresh()es (one render per click).
      const reason = normalizeLicenceReason(licenceOverrideReason)
      const r = await submitMovement(fd, { audience: 'admin', trainingWarnings, licenceOverrideReason: reason || undefined, revalidate: false })
      if (r.ok) {
        results.push({ guardId: t.guardId, ok: true })
      } else {
        results.push({ guardId: t.guardId, ok: false, error: r.error, ...(r.licenceBlocked?.canOverride ? { licenceCanOverride: true as const } : {}) })
      }
    } catch {
      // submitMovement has no top-level catch — an infra throw (rate limiter,
      // RBAC lookup) must not discard the rows already filed in this loop.
      results.push({ guardId: t.guardId, ok: false, error: 'Unexpected error — retry this guard.' })
    }
  }

  // no revalidatePath — the tracker caller router.refresh()es (one render per click).
  return { ok: true, results }
}
