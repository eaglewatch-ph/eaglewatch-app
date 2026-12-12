// lib/training/exam-scoring.ts

export interface ScoreAttemptInput {
  /** The questions presented to the guard (the frozen drawn set). */
  drawnQuestionIds: string[]
  /** questionId → chosen option key (from the client). */
  answers: Record<string, string>
  /** questionId → correct option key (read server-side; never sent to the client). */
  correctByQuestion: Record<string, string>
  /** Module exam pass threshold, 1–100. */
  passPct: number
}

export interface ScoreAttemptResult {
  total: number
  correct: number
  scorePct: number
  passed: boolean
}

/**
 * Pure exam scoring. Only the DRAWN questions count; answers for any other
 * question are ignored. A missing answer or a key that doesn't match the
 * correct key is wrong. An empty draw is 0% and never passes.
 */
export function scoreAttempt(input: ScoreAttemptInput): ScoreAttemptResult {
  const total = input.drawnQuestionIds.length
  let correct = 0
  for (const qid of input.drawnQuestionIds) {
    const chosen = input.answers[qid]
    if (chosen != null && chosen === input.correctByQuestion[qid]) correct++
  }
  const scorePct = total === 0 ? 0 : Math.round((correct / total) * 100)
  const passed = total > 0 && scorePct >= input.passPct
  return { total, correct, scorePct, passed }
}
