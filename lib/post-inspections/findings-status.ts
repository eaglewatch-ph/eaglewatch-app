// Pure status-transition logic for the findings worklist. Extracted from
// findings/actions.ts so the single-row, bulk, and undo actions share one
// source of truth — and because 'use server' files cannot export non-async
// values for unit tests to import.

import type { FindingStatus } from './load-findings'

/** Legal forward transitions (single-row buttons + bulk actions). Undo is
 *  deliberately NOT bound by this map — it restores a recorded prior status
 *  (e.g. resolved → reviewed) through the dedicated restore action. */
export const NEXT_STATUS: Record<FindingStatus, FindingStatus[]> = {
  open: ['reviewed', 'resolved'],
  reviewed: ['resolved', 'open'],
  resolved: ['open'],
}

/** DB patch for a status change — the historical setFindingStatus behavior:
 *  reviewed stamps reviewer, resolved stamps resolver + note, open clears
 *  the resolution fields. */
export function buildStatusPatch(
  status: FindingStatus,
  userId: string,
  nowIso: string,
  note?: string,
): Record<string, unknown> {
  const patch: Record<string, unknown> = { status }
  if (status === 'reviewed') { patch.reviewed_by = userId; patch.reviewed_at = nowIso }
  if (status === 'resolved') {
    patch.resolved_by = userId; patch.resolved_at = nowIso
    patch.resolution_note = (note ?? '').trim() || null
  }
  if (status === 'open') { patch.resolved_by = null; patch.resolved_at = null; patch.resolution_note = null }
  return patch
}

export type BulkTransitionPlan = {
  eligible: { id: string; prev: FindingStatus }[]
  skipped: { id: string; reason: string }[]
}

/** Partition selected rows into apply/skip for a bulk move to `target` —
 *  same rules the single-row action enforces, with per-row skip reasons. */
export function planBulkTransition(
  rows: { id: string; status: FindingStatus }[],
  target: FindingStatus,
): BulkTransitionPlan {
  const eligible: BulkTransitionPlan['eligible'] = []
  const skipped: BulkTransitionPlan['skipped'] = []
  for (const r of rows) {
    if (r.status === target) { skipped.push({ id: r.id, reason: `already ${target}` }); continue }
    if (!NEXT_STATUS[r.status].includes(target)) {
      skipped.push({ id: r.id, reason: `cannot move ${r.status} to ${target}` }); continue
    }
    eligible.push({ id: r.id, prev: r.status })
  }
  return { eligible, skipped }
}
