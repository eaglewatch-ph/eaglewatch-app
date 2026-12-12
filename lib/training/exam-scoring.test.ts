// lib/training/exam-scoring.test.ts
import { describe, it, expect } from 'vitest'
import { scoreAttempt } from './exam-scoring'

const correct = { q1: 'A', q2: 'B', q3: 'C', q4: 'D' }

describe('scoreAttempt', () => {
  it('scores all-correct as 100 and passes', () => {
    expect(scoreAttempt({
      drawnQuestionIds: ['q1', 'q2', 'q3', 'q4'],
      answers: { q1: 'A', q2: 'B', q3: 'C', q4: 'D' },
      correctByQuestion: correct, passPct: 80,
    })).toEqual({ total: 4, correct: 4, scorePct: 100, passed: true })
  })

  it('rounds the percentage and fails below the threshold', () => {
    const r = scoreAttempt({
      drawnQuestionIds: ['q1', 'q2', 'q3', 'q4'],
      answers: { q1: 'A', q2: 'X', q3: 'C', q4: 'X' }, // 2/4 = 50
      correctByQuestion: correct, passPct: 80,
    })
    expect(r).toEqual({ total: 4, correct: 2, scorePct: 50, passed: false })
  })

  it('passes exactly at the threshold (>=)', () => {
    const r = scoreAttempt({
      drawnQuestionIds: ['q1', 'q2', 'q3', 'q4', 'q5'],
      answers: { q1: 'A', q2: 'B', q3: 'C', q4: 'D' }, // 4/5 = 80
      correctByQuestion: { ...correct, q5: 'A' }, passPct: 80,
    })
    expect(r.scorePct).toBe(80)
    expect(r.passed).toBe(true)
  })

  it('treats a missing answer and an unknown key as wrong', () => {
    const r = scoreAttempt({
      drawnQuestionIds: ['q1', 'q2'],
      answers: { q1: 'Z' }, // q1 wrong key, q2 unanswered
      correctByQuestion: correct, passPct: 50,
    })
    expect(r).toEqual({ total: 2, correct: 0, scorePct: 0, passed: false })
  })

  it('an empty draw scores 0 and never passes', () => {
    expect(scoreAttempt({ drawnQuestionIds: [], answers: {}, correctByQuestion: {}, passPct: 1 }))
      .toEqual({ total: 0, correct: 0, scorePct: 0, passed: false })
  })

  it('ignores answers for questions not in the drawn set', () => {
    const r = scoreAttempt({
      drawnQuestionIds: ['q1'],
      answers: { q1: 'A', q2: 'B', q3: 'C' }, // q2/q3 not drawn — must not count
      correctByQuestion: correct, passPct: 100,
    })
    expect(r).toEqual({ total: 1, correct: 1, scorePct: 100, passed: true })
  })
})
