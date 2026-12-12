// lib/uir/bulk.ts
// Pure core for UIR single + bulk status changes. No Supabase / React / server
// imports so it's trivially unit-testable and safe to import from anywhere.
import type { UirReviewStatus } from '@/types/reports'

/** Hard ceiling on a single bulk operation + "select all N matching". */
export const BULK_CAP = 200

export type UirBulkRow = {
  id: string
  store_id: string | null
  detachment_id: string | null
  review_status: string
}

/**
 * The patch applied for a UIR status change. Mirrors the single-row
 * setUirStatus field logic exactly so single + bulk never diverge.
 * `now` is injected for deterministic testing.
 */
export function buildUirStatusPatch(
  status: UirReviewStatus,
  actorId: string,
  opts: { now: string; reviewerNotes?: string | null; rejectionReason?: string | null },
): { patch?: Record<string, unknown>; error?: string } {
  const { now } = opts
  const patch: Record<string, unknown> = { review_status: status, reviewed_at: now }

  if (status === 'for_revision') {
    patch.reviewer_id = actorId
    patch.reviewer_notes = opts.reviewerNotes ?? null
  } else if (status === 'rejected') {
    const reason = (opts.rejectionReason ?? '').trim()
    if (!reason) return { error: 'Rejection reason is required.' }
    patch.rejected_by = actorId
    patch.rejected_at = now
    patch.rejection_reason = reason
  } else if (status === 'approved') {
    patch.reviewer_id = actorId
    patch.approved_by = actorId
    patch.approved_at = now
    patch.reviewer_notes = opts.reviewerNotes ?? null
  } else if (status === 'pending') {
    // Undo: clear reviewer + approver + rejection columns so the row looks fresh.
    patch.reviewer_id = null
    patch.reviewed_at = null
    patch.reviewer_notes = null
    patch.approved_by = null
    patch.approved_at = null
    patch.rejected_by = null
    patch.rejected_at = null
    patch.rejection_reason = null
  }

  return { patch }
}

/** Legal target statuses per current status (the transitions the UI offers). */
export const UIR_BULK_TRANSITIONS: Record<UirReviewStatus, UirReviewStatus[]> = {
  pending: ['approved', 'for_revision', 'rejected'],
  // for_revision → for_revision re-issues/updates the reviewer note on a row
  // already awaiting revision (a follow-up nudge); the rest are normal exits.
  for_revision: ['approved', 'rejected', 'pending', 'for_revision'],
  rejected: ['pending'],
  approved: ['pending'],
}

export function isLegalUirTransition(from: string, to: UirReviewStatus): boolean {
  const allowed = UIR_BULK_TRANSITIONS[from as UirReviewStatus]
  return !!allowed && allowed.includes(to)
}

/**
 * Partition rows (current DB state) into the ids we can update vs the ones to
 * skip, by access + transition-legality. Stale rows (status changed since the
 * page loaded) fall out as `illegal`. Pure; `canAccess` is injected so this has
 * no dependency on lib/auth's server-only graph.
 */
export function partitionUirBulk(
  rows: UirBulkRow[],
  target: UirReviewStatus,
  canAccess: (storeId: string | null, detachmentId: string | null) => boolean,
): { updatable: string[]; skipped: Array<{ id: string; reason: 'no_access' | 'illegal' }> } {
  const updatable: string[] = []
  const skipped: Array<{ id: string; reason: 'no_access' | 'illegal' }> = []
  for (const r of rows) {
    if (!canAccess(r.store_id, r.detachment_id)) { skipped.push({ id: r.id, reason: 'no_access' }); continue }
    if (!isLegalUirTransition(r.review_status, target)) { skipped.push({ id: r.id, reason: 'illegal' }); continue }
    updatable.push(r.id)
  }
  return { updatable, skipped }
}

/** How many single-row statements run at once (see updateUirsOneStatementEach). */
export const UIR_WRITE_WAVE = 8

/**
 * Writes guard_uirs one id per statement. A multi-row UPDATE of a watched guard_uirs column takes the row locks of every changed row in
 * heap-scan order before the McDo sync runs, which can cross the mapping save's ascending lock order (plan
 * docs/superpowers/plans/2026-11-15-mcdo-lock-order.md, R-h(2), C13). One id per statement, ids ascending, makes every statement its own
 * transaction holding a single row; statements run in waves of UIR_WRITE_WAVE consecutive ids (Promise.all per wave).
 * It stops after the first wave that reports an error (every id of that wave still ran and is reported in `done`); `error` is the first
 * error in id order. Plain string order of lowercase uuids equals uuid order.
 */
export async function updateUirsOneStatementEach<V, E>(
  ids: readonly string[],
  run: (id: string) => PromiseLike<{ value: V; error: E | null }>,
  wave: number = UIR_WRITE_WAVE,
): Promise<{ done: { id: string; value: V }[]; error: E | null }> {
  const sorted = [...new Set(ids)].sort()
  const done: { id: string; value: V }[] = []
  let error: E | null = null
  for (let i = 0; i < sorted.length && error === null; i += wave) {
    const results = await Promise.all(sorted.slice(i, i + wave).map(async (id) => ({ id, ...(await run(id)) })))
    for (const r of results) {
      if (r.error !== null) { if (error === null) error = r.error } else done.push({ id: r.id, value: r.value })
    }
  }
  return { done, error }
}
