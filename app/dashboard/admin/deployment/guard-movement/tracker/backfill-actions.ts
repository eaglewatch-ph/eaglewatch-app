'use server'

// ⚠️ Files REAL movement records via submitMovement (rate-limit enforced inside
// it; the employees.status "flip" is a no-op — the guard already holds the
// status being documented). Called only from the admin tracker UI after the
// admin reviews the BackfillDialog. This action must NOT be called from any
// automated script or cron — mirrors mark-returned-actions.ts.
//
// The "RBAC ... enforced inside it" half of that claim used to be here and was
// FALSE: submitMovement's only gate is requireSectionEdit('deployment'), which
// applies the admin-classification axis and returns ok for every non-admin
// (lib/admin-rbac/require.ts:33). "Called only from the admin tracker UI" is a
// statement about the UI, not about who can POST to this endpoint — hence the
// requireAdmin() below.

import { submitMovement } from '@/lib/movements/submit'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { ALL_TRACKER_MOVEMENTS } from './categories'
import {
  BACKFILLABLE_STATUSES,
  filingProblem,
  type BackfillFiling,
  type BackfillRowResult,
} from './backfill'

type BulkBackfillResult =
  | { ok: true; results: BackfillRowResult[] }
  | { ok: false; error: string }

/**
 * File one guard_movement_reports row per filing, documenting the out-status
 * each guard already holds. Sequential (submitMovement is rate-limited at
 * 300/hr per user; the cohort is ≤42 — same reasoning as bulkMarkReturned).
 *
 * Defense-in-depth: the movement type must be one of the 13 out-guard
 * statuses. A crafted request can't use this action to file AOs, terminal
 * statuses, or anything else — the per-type quick-file/AO flows own those.
 */
export async function bulkBackfillMovements(
  filings: BackfillFiling[],
): Promise<BulkBackfillResult> {
  await requireAdmin()
  // submitMovement (called per-row below) already re-checks
  // requireSectionEdit('deployment') internally, but that's an imported
  // helper the static authz checker can't see across the file boundary —
  // asserted again here explicitly. Additive on top of requireAdmin(), not a
  // replacement (see the file header for why the role gate is load-bearing).
  // 'deployment' — this action is reached only from the admin tracker UI
  // under /dashboard/admin/deployment/guard-movement/tracker.
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (filings.length === 0) {
    return { ok: false, error: 'No rows to file.' }
  }

  const results: BackfillRowResult[] = []

  // The table was rendered when the page loaded and the tracker can sit open for hours, and the filings below run
  // one after another: a supervisor may file a report at any point. So each guard is re-checked immediately before
  // ITS submitMovement (not once up front): any tracker report makes the guard no longer status-only. A conflict is a
  // per-guard result; a failed read fails that row and files nothing for it.
  const supabase = await createClient()
  const guardHasReport = async (guardId: string): Promise<boolean> => {
    const found = await selectAllInChunks<{ id: string }>(
      [guardId],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any)
        .from('guard_movement_reports')
        .select('id, guard_id')
        .in('review_status', ['pending', 'needs_review', 'acknowledged', 'flagged', 'approved_back_to_duty'])
        .in('movement_type', ALL_TRACKER_MOVEMENTS as readonly string[])
        .in('guard_id', chunk),
    )
    return found.length > 0
  }

  for (const f of filings) {
    if (!BACKFILLABLE_STATUSES.has(f.movementType)) {
      results.push({ guardId: f.guardId, ok: false, error: 'Not a backfillable status.' })
      continue
    }
    if (!f.detachmentId) {
      results.push({ guardId: f.guardId, ok: false, error: 'No detachment on record' })
      continue
    }
    const problem = filingProblem(f.movementType, f.effectiveDate, f.expectedReturn)
    if (problem) {
      results.push({ guardId: f.guardId, ok: false, error: problem })
      continue
    }
    try {
      if (await guardHasReport(f.guardId)) {
        results.push({ guardId: f.guardId, ok: false, error: 'A report was filed for this guard since the page loaded. Refresh and review it instead.' })
        continue
      }
    } catch (e) {
      console.error('[backfill] report re-check failed', e)
      results.push({ guardId: f.guardId, ok: false, error: 'Could not re-check this guard for a newly filed report. Nothing was filed for them. Retry this row.' })
      continue
    }

    const fd = new FormData()
    fd.set('movementType', f.movementType)
    fd.set('guardId', f.guardId)
    fd.set('detachmentId', f.detachmentId)
    fd.set('effectiveDate', f.effectiveDate)
    if (f.expectedReturn) fd.set('expectedReturn', f.expectedReturn)
    fd.set('notes', f.notes)

    try {
      // requireNoTrackerReport: the re-check above is the friendly early answer; the database repeats it under the guard's lock (two admins).
      // revalidate:false / no revalidatePath — the tracker caller router.refresh()es (one render per click).
      // expectedGuardStatus: the status the admin selected (backfillable types map 1:1 to statuses). Without it submitMovement would expect the status
      // it reads now, and a guard another admin already moved (an assignment order back to duty) would be reverted to the stale leave.
      const r = await submitMovement(fd, { audience: 'admin', revalidate: false, requireNoTrackerReport: true, expectedGuardStatus: f.movementType })
      if (r.ok && r.isDuplicate) {
        // The database parked this filing as a needs_review duplicate of an existing report: nothing new is in force.
        results.push({ guardId: f.guardId, ok: false, error: 'Already filed — sent for review.' })
      } else if (r.ok) {
        results.push({ guardId: f.guardId, ok: true })
      } else {
        results.push({ guardId: f.guardId, ok: false, error: r.error })
      }
    } catch {
      // submitMovement has no top-level catch — an infra throw (rate limiter,
      // RBAC lookup) must not discard the rows already filed in this loop.
      results.push({ guardId: f.guardId, ok: false, error: 'Unexpected error — retry this row.' })
    }
  }

  // no revalidatePath — the tracker caller router.refresh()es (one render per click).
  return { ok: true, results }
}
