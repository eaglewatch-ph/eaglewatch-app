// lib/movements/training-warning.ts
//
// The advisory training-eligibility snapshot stamped on an assignment_order
// row at filing time (spec: training-assignment-gate), plus every display
// string built from it. Read-only for the UI — the snapshot is written
// server-side by submitMovement and never updated afterwards.
//
// Two shapes reach these helpers: the STORED snapshot (snake_case, straight
// off the jsonb column) and the LIVE pre-filing check (camelCase,
// AssignmentTrainingWarning). Both funnel through the same phrase builder so
// "Training gap" reads identically wherever it appears.
//
// Every snapshot field is optional: it's a jsonb column and rows filed before
// the feature shipped carry NULL.
import { fmtDate } from './format'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'

export type TrainingWarningSnapshot = {
  reason?: string
  curriculum_id?: string | null
  curriculum_name?: string | null
  worst_due_at?: string | null
  grace_ends_at?: string | null
  past_grace?: boolean
  mode?: string
  checked_at?: string
}

type GapParts = {
  curriculumName: string | null
  reason: string | null
  worstDueAt: string | null
  pastGrace: boolean
}

const fromSnapshot = (w: TrainingWarningSnapshot): GapParts => ({
  curriculumName: w.curriculum_name ?? null,
  reason: w.reason ?? null,
  worstDueAt: w.worst_due_at ?? null,
  pastGrace: !!w.past_grace,
})

const fromLive = (w: AssignmentTrainingWarning): GapParts => ({
  curriculumName: w.curriculumName,
  reason: w.reason,
  worstDueAt: w.worstDueAt,
  pastGrace: w.severity === 'past_grace',
})

/** e.g. "Foot Locker refresher overdue (due Aug 15, 2026), past grace" */
function gapPhrase(p: GapParts, fallbackCurriculum: string): string {
  const curriculum = p.curriculumName ?? fallbackCurriculum
  const kind = p.reason === 'overdue' ? 'refresher overdue' : 'incomplete'
  // worstDueAt is a full ISO timestamp; slice to the bare date first — fmtDate's
  // noon-anchor trick expects YYYY-MM-DD and yields Invalid Date on a timestamp.
  const due = p.worstDueAt ? ` (due ${fmtDate(p.worstDueAt.slice(0, 10))})` : ''
  const grace = p.pastGrace ? ', past grace' : ''
  return `${curriculum} ${kind}${due}${grace}`
}

/** Tooltip for the stored-snapshot "Training gap" chip on movement rows. */
export function trainingWarningTooltip(w: TrainingWarningSnapshot): string {
  return `Training gap at filing: ${gapPhrase(fromSnapshot(w), 'enforced curriculum')}`
}

/** Tooltip for the LIVE check (tracker mark-returned confirm). Same detail, no
 *  "at filing" past tense — nothing has been filed yet at that point. */
export function liveTrainingWarningTooltip(w: AssignmentTrainingWarning): string {
  return `Training gap: ${gapPhrase(fromLive(w), 'Enforced training')}`
}

/** One-line summary for the movement detail body. */
export function trainingWarningSummary(w: TrainingWarningSnapshot): string {
  const p = fromSnapshot(w)
  const curriculum = p.curriculumName ?? 'Enforced curriculum'
  const kind = p.reason === 'overdue' ? 'refresher overdue' : 'incomplete'
  const due = p.worstDueAt ? ` · due ${fmtDate(p.worstDueAt.slice(0, 10))}` : ''
  return `${curriculum} — ${kind}${due} · ${p.pastGrace ? 'past grace' : 'within grace'}`
}
