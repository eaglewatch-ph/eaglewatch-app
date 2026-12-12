// lib/post-inspections/findings.ts
//
// Pure, client-safe derivation of Post Inspections findings (PR5). A finding
// is one flagged answer, one over-distance submission, or one "bunched near
// shift end" burst. The server orchestrator (process-findings.ts) loads the
// data, calls these, and upserts by dedupe_key. Thresholds are v1 constants
// (spec: only target_pct is per-detachment configurable).

import { inspectionDateForShift, phtMinuteOfDay } from './rounds'
import type { QuestionDraft } from './form'

export type FindingKind = 'equipment' | 'visitation' | 'turnover' | 'pattern' | 'distance' | 'custom' | 'missed_round'
export type FindingSeverity = 'warning' | 'serious'

/** Display labels for finding kinds — shared by the Findings tab chips and
 *  the PR8 compliance-report PDF. */
export const KIND_LABELS: Record<FindingKind, string> = {
  equipment: 'Equipment', visitation: 'Visitation', turnover: 'Turnover',
  pattern: 'Pattern', distance: 'Distance', custom: 'Other', missed_round: 'Missed round',
}

export type DerivedFinding = {
  dedupeKey: string
  submissionId: string | null
  kind: FindingKind
  severity: FindingSeverity
  title: string
  details: Record<string, unknown>
}

/** The submission slice the detectors need. */
export type FindingSubmission = {
  id: string
  detachment_id: string
  submitted_by: string
  shift: 'DS' | 'NS'
  filed_at: string
  distance_m: number | null
}

/** The answer slice (from inspection_answers). */
export type FindingAnswer = {
  question_id: string
  question_key: string
  flagged: boolean
  flag_severity: FindingSeverity | null
  value_choice: string | null
  value_text: string | null
  value_number: number | null
  value_time: string | null
}

/** Per-detachment detector thresholds (stored on inspection_configs). */
export type DetectorThresholds = {
  distanceThresholdM: number
  backfillMinCount: number
  backfillWindowMin: number
  backfillNearEndMin: number
}

export const DEFAULT_DETECTOR_THRESHOLDS: DetectorThresholds = {
  distanceThresholdM: 200,
  backfillMinCount: 5,
  backfillWindowMin: 20,
  backfillNearEndMin: 45,
}

// Back-compat named constants (still used by tests + as the migration defaults).
export const DISTANCE_THRESHOLD_M = DEFAULT_DETECTOR_THRESHOLDS.distanceThresholdM
export const BACKFILL_MIN_COUNT = DEFAULT_DETECTOR_THRESHOLDS.backfillMinCount
export const BACKFILL_WINDOW_MIN = DEFAULT_DETECTOR_THRESHOLDS.backfillWindowMin
export const BACKFILL_NEAR_END_MIN = DEFAULT_DETECTOR_THRESHOLDS.backfillNearEndMin

/** v1 flag->kind: the C/I/N-A equipment checklist is the dominant flagged type. */
function flagKind(type: QuestionDraft['type']): FindingKind {
  return type === 'checklist_cina' ? 'equipment' : 'custom'
}

function answerDisplay(a: FindingAnswer): string {
  return a.value_choice ?? a.value_text ?? (a.value_number !== null ? String(a.value_number) : (a.value_time ?? '—'))
}

/** One finding per flagged answer whose question is in the pinned set. */
export function deriveAnswerFindings(
  submission: FindingSubmission,
  answers: FindingAnswer[],
  questions: QuestionDraft[],
): DerivedFinding[] {
  const byKey = new Map(questions.map((q) => [q.question_key, q]))
  const out: DerivedFinding[] = []
  for (const a of answers) {
    if (!a.flagged) continue
    const q = byKey.get(a.question_key)
    if (!q) continue
    // A flagged answer always warrants a finding; if the severity column is
    // somehow null (should not happen — the filer sets both together), default
    // to 'warning' rather than silently dropping the flag.
    const severity = a.flag_severity ?? 'warning'
    out.push({
      dedupeKey: `flag:${submission.id}:${a.question_id}`,
      submissionId: submission.id,
      kind: flagKind(q.type),
      severity,
      title: `${q.label || 'Untitled question'}: ${answerDisplay(a)}`,
      details: { question_key: a.question_key, section: q.section_label, value: answerDisplay(a) },
    })
  }
  return out
}

/** One finding when the submission was filed too far from the site. */
export function deriveDistanceFinding(
  submission: FindingSubmission,
  thresholds: DetectorThresholds = DEFAULT_DETECTOR_THRESHOLDS,
): DerivedFinding | null {
  const d = submission.distance_m
  const limit = thresholds.distanceThresholdM
  if (d === null || !Number.isFinite(d) || d <= limit) return null
  return {
    dedupeKey: `distance:${submission.id}`,
    submissionId: submission.id,
    kind: 'distance',
    severity: 'warning',
    title: `Filed ${Math.round(d)} m from site (over ${limit} m)`,
    details: { distance_m: Math.round(d), threshold_m: limit },
  }
}

/**
 * Backfill detector: >= BACKFILL_MIN_COUNT of this filer's submissions falling
 * within a BACKFILL_WINDOW_MIN span whose LAST filing is within
 * BACKFILL_NEAR_END_MIN of shift end (a bunched end-of-shift dump, vs steady
 * filing across the shift). `subs` are all of ONE filer's covered submissions
 * for ONE shift + effective day. `shiftEndMinute` = the shift's final
 * round-window end on the SAME normalized timeline used below (1080 = 18:00
 * for DS; NS normalizes 06:00-next-morning to 1080 — the caller must pass it
 * through the identical `(end + DAY - 12*60) % DAY` map). Returns null (never
 * throws) when nothing qualifies.
 */
export function deriveBackfillFinding(
  subs: FindingSubmission[],
  shiftEndMinute: number,
  thresholds: DetectorThresholds = DEFAULT_DETECTOR_THRESHOLDS,
): DerivedFinding | null {
  const { backfillMinCount, backfillWindowMin, backfillNearEndMin } = thresholds
  if (subs.length < backfillMinCount) return null
  const shift = subs[0].shift
  // Continuous PHT minute for ordering: NS pivots at noon so 02:00 sorts after
  // 22:00. Identical single-pivot map as rounds.ts:roundStatus — provably
  // continuous across midnight (23:59→719, 00:00→720), no NS submission ever
  // sits near the noon discontinuity.
  const DAY = 24 * 60
  const norm = (ms: number) => {
    const m = phtMinuteOfDay(ms)
    return shift === 'NS' ? (m + DAY - 12 * 60) % DAY : m
  }
  const items = subs
    .map((s) => ({ s, min: norm(Date.parse(s.filed_at)) }))
    .filter((x) => Number.isFinite(x.min)) // drop unparseable filed_at (never fabricate NaN output)
    .sort((a, b) => a.min - b.min)
  if (items.length < backfillMinCount) return null
  // Sliding window of backfillMinCount consecutive filings.
  for (let i = 0; i + backfillMinCount - 1 < items.length; i++) {
    const j = i + backfillMinCount - 1
    const span = items[j].min - items[i].min
    if (span > backfillWindowMin) continue
    if (shiftEndMinute - items[j].min > backfillNearEndMin) continue
    if (items[j].min - shiftEndMinute > backfillNearEndMin) continue // guard: not long past end
    const last = items[j].s
    // Effective shift-day (NS before noon rolls back a day) — matches the
    // inspection_date convention the caller uses to group these submissions.
    const effDate = inspectionDateForShift(shift, Date.parse(last.filed_at))
    return {
      dedupeKey: `backfill:${last.detachment_id}:${last.submitted_by}:${shift}:${effDate}`,
      submissionId: last.id,
      kind: 'pattern',
      severity: 'warning',
      title: `${backfillMinCount}+ checks bunched within ${span} min near shift end`,
      details: { count: backfillMinCount, span_min: span, shift },
    }
  }
  return null
}
