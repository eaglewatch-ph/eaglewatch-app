import { beforeEach, describe, expect, it, vi } from 'vitest'

// submitExamAttempt: the update is guarded with .is('submitted_at', null), but a second concurrent submit then updates
// ZERO rows without an error. It must stop there ("already submitted"), not re-count attempts, not fire the
// final-attempt notice again and not re-run the enrollment flip.
const h = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
  seen: [] as string[],
  notifySupervisors: vi.fn(async () => ({})),
  notifyAdmins: vi.fn(async () => ({})),
  recompute: vi.fn(async () => undefined),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async () => ({ employeeId: 'emp-1', readFailed: false }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'limited' })) }))
vi.mock('@/lib/supabase/user-facing-error', () => ({ userFacingDbError: (_e: unknown, f: string) => f }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: h.notifySupervisors }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))
vi.mock('@/lib/training/completion', () => ({
  recomputeAndFlipEnrollment: h.recompute, curriculumIdForModule: async () => 'cur-1',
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
      b.single = () => settle('single')
      b.then = (res: any, rej: any) => settle('await').then(res, rej)
      return b
    },
  }),
}))

import { submitExamAttempt } from '../actions'

const ATTEMPT = { id: 'a1', employee_id: 'emp-1', exam_id: 'ex1', drawn_question_ids: ['q1'], submitted_at: null, started_at: new Date().toISOString() }

beforeEach(() => {
  vi.clearAllMocks()
  h.seen.length = 0
  h.results = {
    'training_exam_attempts.select.single': { data: ATTEMPT },
    'training_exams.select.single': { data: { pass_pct: 80, module_id: 'm1', attempts_before_alert: 1, show_answers_policy: 'after_pass' } },
    'training_exam_questions.select.await': { data: [{ id: 'q1', correct_key: 'A' }] },
    'training_exam_attempts.select.await': { count: 1 },
    'employees.select.single': { data: { full_name: 'Test Guard', guard_code: 'G-1', detachment_id: 'd1' } },
  }
})

describe('submitExamAttempt: double submit', () => {
  it('an update that matched no row returns "already submitted" and fires no notice, count or enrollment flip', async () => {
    h.results['training_exam_attempts.update.await'] = { data: [], error: null }
    const res = await submitExamAttempt('a1', { q1: 'B' })
    expect(res).toEqual({ ok: false, error: 'This attempt was already submitted.' })
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.recompute).not.toHaveBeenCalled()
    expect(h.seen).not.toContain('training_exam_attempts.select.await') // no attempt re-count
  })

  it('the winning submit (one row updated) still scores, counts and fires the final-attempt notice once', async () => {
    h.results['training_exam_attempts.update.await'] = { data: [{ id: 'a1' }], error: null }
    const res = await submitExamAttempt('a1', { q1: 'B' })
    expect(res).toMatchObject({ ok: true, data: { passed: false, attemptNumber: 1 } })
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
  })
})
