// lib/post-inspections/filing.ts
//
// Pure filing math for Post Inspections PR3 (client-safe): answer validation
// against the published question set, answer→row mapping (typed columns,
// flag evaluation), and per-assignment progress for the filing home.

import { isCanonicalMediaLink, parseMediaRef } from '@/lib/storage/media-ref'
import { CINA_CHOICES, YES_NO_CHOICES, evaluateFlagRule, type QuestionDraft } from './form'
import { coveredPostIds } from './settings'
import type {
  InspectionAssignment, InspectionQuadrantPost, PoolPost, SubmissionLite,
} from './types'

export type AnswerMap = Record<string, string>

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/**
 * Validate ONE answer; returns a bare error message or null. Same rules as
 * validateAnswers, minus the "<label>: " prefix (for inline field display).
 */
export function validateAnswer(q: QuestionDraft, value: string): string | null {
  const raw = (value ?? '').trim()
  if (!raw) return q.required ? 'This answer is required.' : null
  switch (q.type) {
    case 'checklist_cina':
      return CINA_CHOICES.some((c) => c.value === raw) ? null : 'Invalid answer.'
    case 'yes_no':
      return YES_NO_CHOICES.some((c) => c.value === raw) ? null : 'Invalid answer.'
    case 'choice':
      return q.options.map((o) => o.trim()).includes(raw) ? null : 'Pick one of the listed options.'
    case 'number':
      return Number.isFinite(Number(raw)) ? null : 'Enter a number.'
    case 'time':
      return TIME_RE.test(raw) ? null : 'Enter a valid time (HH:MM).'
    case 'photo':
      // The app's photo link, or a public link an open tab or a queued filing still sends. A video is not a photo.
      if (parseMediaRef(raw)?.bucket === 'videos') return 'Photo upload has not finished.'
      return isCanonicalMediaLink(raw) || /^https?:\/\//.test(raw) ? null : 'Photo upload has not finished.'
    default:
      return null
  }
}

/**
 * Validate an answer map against the question set. Returns human-readable
 * errors (empty = valid). Photo answers arrive as uploaded URLs (the client
 * merges EagerUploader URLs into the map before validating/submitting).
 */
export function validateAnswers(questions: QuestionDraft[], answers: AnswerMap): string[] {
  const errors: string[] = []
  for (const q of questions) {
    const msg = validateAnswer(q, answers[q.question_key] ?? '')
    if (msg) errors.push(`${q.label || 'Untitled question'}: ${msg}`)
  }
  return errors
}

export type AnswerRowInput = {
  question_id: string
  question_key: string
  value_text: string | null
  value_number: number | null
  value_time: string | null
  value_choice: string | null
  photo_url: string | null
  flagged: boolean
  flag_severity: 'warning' | 'serious' | null
}

/**
 * Map answered questions to inspection_answers rows: one row per ANSWERED
 * question, value routed to its typed column, flag evaluated with the same
 * evaluateFlagRule the renderer uses for live hints.
 *
 * Invariant: `questions` and `questionIdByKey` MUST come from the same
 * question-set load — answers whose key is missing from the map are
 * silently dropped.
 */
export function answersToRows(
  questions: QuestionDraft[],
  answers: AnswerMap,
  questionIdByKey: Record<string, string>,
): AnswerRowInput[] {
  const rows: AnswerRowInput[] = []
  for (const q of questions) {
    const raw = (answers[q.question_key] ?? '').trim()
    if (!raw) continue
    const questionId = questionIdByKey[q.question_key]
    if (!questionId) continue
    const flagged = evaluateFlagRule(q.flag_rule, raw)
    const row: AnswerRowInput = {
      question_id: questionId,
      question_key: q.question_key,
      value_text: null, value_number: null, value_time: null, value_choice: null, photo_url: null,
      flagged,
      flag_severity: flagged && q.flag_rule ? q.flag_rule.severity : null,
    }
    switch (q.type) {
      case 'checklist_cina':
      case 'yes_no':
      case 'choice':
        row.value_choice = raw
        break
      case 'number':
        row.value_number = Number(raw)
        break
      case 'time':
        row.value_time = raw
        break
      case 'photo':
        row.photo_url = raw
        break
      case 'short_text':
      case 'long_text':
        row.value_text = raw
        break
    }
    rows.push(row)
  }
  return rows
}

export type PostProgress = {
  postId: string
  postCode: string
  postName: string
  /** One dot per round (index 0 = round 1); true = at least one check filed in that round. */
  dots: boolean[]
  /** Checks with no inferred round (or round > rounds_per_shift). */
  extra: number
}

export type AssignmentProgress = {
  filed: number
  required: number
  perPost: PostProgress[]
}

/**
 * Progress for one assignment on the filing home: filed count (submissions
 * today on covered posts, this shift) vs required_checks_per_shift, and
 * per-post round dots (●●○○).
 */
export function assignmentProgress(
  assignment: InspectionAssignment,
  posts: PoolPost[],
  membership: InspectionQuadrantPost[],
  submissions: SubmissionLite[],
): AssignmentProgress {
  const covered = coveredPostIds(
    { coversAll: assignment.covers_all, quadrantIds: assignment.quadrant_ids, shift: assignment.shift },
    posts, membership,
  ).filter((id) => id !== assignment.supervisory_post_id)
  const coveredSet = new Set(covered)
  const relevant = submissions.filter((s) => s.shift === assignment.shift && coveredSet.has(s.post_id))

  const byId = new Map(posts.map((p) => [p.id, p]))
  const perPost: PostProgress[] = covered
    .map((id) => byId.get(id))
    .filter((p): p is PoolPost => Boolean(p))
    .sort((a, b) => a.display_order - b.display_order)
    .map((p) => {
      const mine = relevant.filter((s) => s.post_id === p.id)
      const dots = Array.from({ length: assignment.rounds_per_shift }, (_, i) =>
        mine.some((s) => s.round_no === i + 1),
      )
      const extra = mine.filter((s) => s.round_no === null || s.round_no > assignment.rounds_per_shift).length
      return { postId: p.id, postCode: p.post_code, postName: p.post_name, dots, extra }
    })

  return { filed: relevant.length, required: assignment.required_checks_per_shift, perPost }
}
