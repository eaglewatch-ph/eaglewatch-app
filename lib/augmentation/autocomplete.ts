// lib/augmentation/autocomplete.ts
//
// PR5c Task 5c-1: auto-complete ("close out") awaiting-closeout augmentation
// reports whose actual DTR exactly matches the plan, so humans only handle
// mismatches. Reuses the same compareCloseout/getCloseoutComparison read
// (lib/augmentation/closeout-data.ts) and complete_augmentation_report RPC
// path as the manual closeoutAugmentation server action
// (app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-actions.ts) — this is the
// unattended, exact-match-only subset of that same flow.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayPHT } from '@/lib/datetime/pht'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { getCloseoutComparison } from './closeout-data'
import { notifyCloseoutAfterWrite } from './notify'


export type AugmentationAutocompleteResult = {
  examined: number
  completed: number
  skipped: number
  errored: number
  /** withCronHealth reserved keys — set only when errored > 0 so a partial
   *  failure records as amber "degraded" (non-paging) instead of hard-failed. */
  degraded?: true
  degraded_detail?: string
}

/**
 * Sweep every awaiting-closeout report (approved AND end_date < today AND
 * completed_at IS NULL — the isAwaitingCloseout predicate from
 * lib/augmentation/derived.ts, re-expressed as a SQL filter since this needs
 * the whole set rather than one row) and auto-complete the ones that need no
 * human judgement:
 *  - Reductions (`isReduction: true` — no augmenting guard, so no DTR to
 *    match) are a plain confirm: always auto-complete.
 *  - Augmentations only auto-complete on an exact DTR match
 *    (`comparison.isExactMatch`); any missed or extra day is left for a human
 *    to review and pick a finalEndDate via the admin closeout panel.
 *
 * Per-row errors (a bad comparison read or a failing RPC) are caught, counted,
 * logged, and skipped over so one bad report can't abort the whole nightly
 * sweep — matching the per-target atomic-RPC loop in
 * lib/movements/awol-sweep.ts:runAwolUnverifiedSweep. When any row errored the
 * result carries the withCronHealth reserved keys `degraded: true` +
 * `degraded_detail`, so the run records as amber "degraded" (non-paging,
 * retried next night) rather than hard-failed. notifyCloseoutAfterWrite never
 * throws by design (a notify failure must not undo a real completion), so it
 * lives outside the counted per-row failure path.
 */
export async function runAugmentationAutocomplete(
  supabase: SupabaseClient,
): Promise<AugmentationAutocompleteResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const today = todayPHT()

  const { data: rows, error } = await sb
    .from('augmentation_reports')
    .select('id')
    .eq('review_status', 'approved')
    .is('completed_at', null)
    .lt('end_date', today)

  if (error) {
    throw new Error(`runAugmentationAutocomplete: read failed — ${error.message}`)
  }

  const candidates = (rows ?? []) as { id: string }[]
  let completed = 0
  let skipped = 0
  let errored = 0

  for (const row of candidates) {
    try {
      const result = await getCloseoutComparison(row.id)
      const isExact = result.isReduction || result.comparison.isExactMatch
      if (!isExact) {
        skipped += 1
        continue
      }

      // completed_by is a nullable FK to auth.users, so NULL would also
      // satisfy the constraint, but stamping the system actor keeps "who
      // closed this out" meaningful in the UI/audit trail instead of blank.
      const { error: rpcErr } = await sb.rpc('complete_augmentation_report', {
        p_report_id: row.id,
        p_actor: SYSTEM_ACTOR_ID,
        p_final_end_date: null,
      })
      if (rpcErr) {
        throw new Error(`complete_augmentation_report failed — ${rpcErr.message}`)
      }
      completed += 1

      // Every approved report should carry an idof_entry_id (the approve RPC
      // always sets it), but guard defensively — notifyCloseoutAfterWrite
      // requires a non-null idofId to stamp accounting_informed_at. This is
      // fire-and-forget (never throws), so it stays inside the try but can't
      // turn a committed completion into a counted failure.
      if (result.report.idofEntryId) {
        const matchedDays = result.isReduction ? 0 : result.comparison.matchedCount
        const plannedDays = result.isReduction ? 0 : result.comparison.plannedCount
        await notifyCloseoutAfterWrite(sb, {
          idofId: result.report.idofEntryId,
          reportId: row.id,
          detachmentId: result.report.detachmentId,
          detachmentName: result.report.detachmentName ?? 'Unknown site',
          matchedDays,
          plannedDays,
        })
      }
    } catch (e) {
      // One bad report must not abort the sweep or fail (page) the whole run —
      // count it, log it, and move on. degraded (below) flags the partial fail.
      errored += 1
      console.error('[cron/augmentation-autocomplete] report failed', { reportId: row.id, error: e })
      continue
    }
  }

  const result: AugmentationAutocompleteResult = {
    examined: candidates.length,
    completed,
    skipped,
    errored,
  }
  if (errored > 0) {
    result.degraded = true
    result.degraded_detail = `${errored} report(s) failed to auto-complete; ${completed} completed, ${skipped} skipped (mismatch). See logs for report ids.`
  }
  return result
}
