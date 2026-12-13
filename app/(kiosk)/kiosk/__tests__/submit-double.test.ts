import { beforeEach, describe, expect, it, vi } from 'vitest'

// kioskSubmitExam: a second concurrent submit of the same attempt updates ZERO rows (the .is('submitted_at', null) guard)
// without an error. It must return "already submitted" instead of a score, and must not re-run the enrollment flip.
const h = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
  seen: [] as string[],
  recompute: vi.fn(async () => undefined),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true, userId: 'op-1' } })),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'limited' })) }))
vi.mock('@/lib/training/kiosk', () => ({ resolveOpenKioskSession: async () => ({ id: 's1', employee_id: 'emp-1' }) }))
vi.mock('@/lib/training/assignment', () => ({ resolveEnrolledCurriculumIds: vi.fn() }))
vi.mock('@/lib/training/completion', () => ({
  recomputeAndFlipEnrollment: h.recompute, curriculumIdForModule: async () => 'cur-1', curriculumIdForLesson: vi.fn(),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let first = ''
      const b: any = {}
      for (const op of ['select', 'update', 'eq', 'is', 'in', 'not']) {
        b[op] = (..._a: unknown[]) => { if (!first) first = op; return b }
      }
      const settle = (kind: string) => {
        const key = `${table}.${first}.${kind}`
        h.seen.push(key)
        return Promise.resolve(h.results[key] ?? { data: null, error: null })
      }
      b.maybeSingle = () => settle('single')
      b.then = (res: any, rej: any) => settle('await').then(res, rej)
      return b
    },
  }),
}))

import { kioskSubmitExam } from '../actions'

const ATTEMPT = { id: 'a1', employee_id: 'emp-1', exam_id: 'ex1', drawn_question_ids: ['q1'], submitted_at: null, started_at: new Date().toISOString() }

beforeEach(() => {
  vi.clearAllMocks()
  h.seen.length = 0
  h.results = {
    'training_exam_attempts.select.single': { data: ATTEMPT },
    'training_exams.select.single': { data: { pass_pct: 50, module_id: 'm1', attempts_before_alert: 3, show_answers_policy: 'after_pass' } },
    'training_exam_questions.select.await': { data: [{ id: 'q1', correct_key: 'A' }] },
    'training_exam_attempts.select.await': { count: 1 },
  }
})

describe('kioskSubmitExam: double submit', () => {
  it('an update that matched no row returns "already submitted", with no enrollment flip or re-count', async () => {
    h.results['training_exam_attempts.update.await'] = { data: [], error: null }
    const res = await kioskSubmitExam('s1', 'a1', { q1: 'A' })
    expect(res).toEqual({ ok: false, error: 'This attempt was already submitted.' })
    expect(h.recompute).not.toHaveBeenCalled()
    expect(h.seen).not.toContain('training_exam_attempts.select.await')
  })

  it('the winning submit (one row updated) still returns the score and flips enrollment', async () => {
    h.results['training_exam_attempts.update.await'] = { data: [{ id: 'a1' }], error: null }
    const res = await kioskSubmitExam('s1', 'a1', { q1: 'A' })
    expect(res).toMatchObject({ ok: true, data: { passed: true, attemptNumber: 1 } })
    expect(h.recompute).toHaveBeenCalledTimes(1)
  })
})
