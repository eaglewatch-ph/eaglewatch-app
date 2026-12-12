// lib/experience/revert-plan.ts
//
// Pure lifecycle math for "step this milestone award back exactly one state".
// Extracted from the awards actions so the single-row Revert button and the
// bulk "Revert selected" action share ONE definition of what a revert means —
// a second hand-rolled copy in the batch path is exactly how the two would
// drift (e.g. bulk forgetting that a skipped row which was never prepared
// must be DELETED, not stepped back to 'prepared' it never had).
//
// No Supabase/server imports — cheap to unit test.
import type { MilestoneAwardStatus } from './types'

/** The subset of an award row the plan depends on. */
export type RevertSubject = {
  id: string
  status: MilestoneAwardStatus
  /** Non-null iff the row was ever Prepared — decides whether a skipped row
   *  steps back to 'prepared' or disappears entirely. */
  prepared_at: string | null
}

export type RevertPlan =
  /** Row survives, stepped back to 'prepared'. `clears` names the transition
   *  columns to null out. `from` is the status the UPDATE is guarded on
   *  (optimistic lock — a row that moved underneath us must not transition). */
  | { kind: 'update'; to: 'prepared'; from: 'awarded' | 'skipped'; label: string }
  /** Row had no earlier state to fall back to — deleting it IS "back to
   *  pending", since a pending milestone is represented by the absence of a
   *  row (see awards/data.ts). */
  | { kind: 'delete'; to: 'pending'; label: string }

/**
 * Steps a row back exactly one lifecycle state:
 *   awarded  -> prepared
 *   skipped  -> prepared  (if it had been prepared first)
 *   skipped  -> pending   (delete — it was skipped straight from pending)
 *   prepared -> pending   (delete)
 * Returns null for a status with nowhere to step back to.
 */
export function planMilestoneRevert(subject: RevertSubject): RevertPlan | null {
  if (subject.status === 'awarded') {
    return { kind: 'update', to: 'prepared', from: 'awarded', label: 'awarded->prepared' }
  }
  if (subject.status === 'skipped') {
    return subject.prepared_at != null
      ? { kind: 'update', to: 'prepared', from: 'skipped', label: 'skipped->prepared' }
      : { kind: 'delete', to: 'pending', label: 'skipped->pending' }
  }
  if (subject.status === 'prepared') {
    return { kind: 'delete', to: 'pending', label: 'prepared->pending' }
  }
  return null
}

/** The transition columns a revert nulls out, keyed by the status being undone. */
export const REVERT_CLEARED_COLUMNS: Record<'awarded' | 'skipped', Record<string, null>> = {
  awarded: { awarded_at: null, awarded_by: null, awarded_note: null },
  skipped: { skipped_at: null, skipped_by: null, skipped_note: null },
}

export type RevertGroups = {
  /** ids to UPDATE back to 'prepared', keyed by the status being undone. */
  toPrepared: Record<'awarded' | 'skipped', string[]>
  /** ids to DELETE (back to pending). */
  toPending: string[]
  /** ids with no legal revert — reported, never silently dropped. */
  unrevertable: string[]
}

/** Buckets a batch of rows into the minimum set of DB operations. */
export function groupMilestoneReverts(subjects: RevertSubject[]): RevertGroups {
  const groups: RevertGroups = {
    toPrepared: { awarded: [], skipped: [] },
    toPending: [],
    unrevertable: [],
  }
  for (const s of subjects) {
    const plan = planMilestoneRevert(s)
    if (plan == null) groups.unrevertable.push(s.id)
    else if (plan.kind === 'update') groups.toPrepared[plan.from].push(s.id)
    else groups.toPending.push(s.id)
  }
  return groups
}
