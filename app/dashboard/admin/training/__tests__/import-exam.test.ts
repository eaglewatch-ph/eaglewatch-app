import { beforeEach, describe, expect, it, vi } from 'vitest'

// importExam is ONE database call (training_import_exam: settings upsert + per-exam lock + old questions retired, never
// deleted + new questions inserted, in one transaction; proved in supabase/tests/training_import_exam.test.sql). The
// app side must make exactly that one call, with every parsed question, and report an error as "unchanged".
const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
  requireSectionView: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: vi.fn(() => ({ message: 'rate limited' })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) } })),
}))
vi.mock('@/lib/supabase/user-facing-error', () => ({
  userFacingDbError: (_e: unknown, fallback: string) => fallback,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({ rpc: h.rpc, from: h.from })),
}))

import { importExam } from '../actions'

const INPUT = {
  moduleId: '11111111-1111-4111-8111-111111111111', passPct: 80, drawCount: 2, attemptsBeforeAlert: 3,
  timeLimitSeconds: null, showAnswersPolicy: 'after_pass' as const,
  rawQuestions: 'Q: First new question?\n*A) Yes\nB) No\nHint: think\n\nQ: Second new question?\nA) Up\n*B) Down',
}

beforeEach(() => {
  h.rpc.mockReset()
  h.from.mockReset()
  h.rpc.mockResolvedValue({ data: 2, error: null })
})

describe('importExam: one atomic database call', () => {
  it('sends the settings and every parsed question in a single training_import_exam call, and touches no table directly', async () => {
    const res = await importExam(INPUT)
    expect(res).toEqual({ ok: true, data: { imported: 2 } })
    // Failure caught: separate settings / delete / insert statements let a second import (or an error half way) leave
    // two active banks, a wiped bank, or new settings on the old bank.
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.from).not.toHaveBeenCalled()
    const [name, args] = h.rpc.mock.calls[0]
    expect(name).toBe('training_import_exam')
    expect(args).toMatchObject({
      p_module_id: INPUT.moduleId, p_pass_pct: 80, p_draw_count: 2, p_attempts_before_alert: 3,
      p_time_limit_seconds: null, p_show_answers_policy: 'after_pass',
    })
    expect(args.p_questions).toHaveLength(2)
    expect(args.p_questions[0]).toEqual({
      stem: 'First new question?', options: [{ key: 'A', text: 'Yes' }, { key: 'B', text: 'No' }],
      correct_key: 'A', explanation: null, hint: 'think',
    })
  })

  it('a database error returns the fixed "unchanged" message and never the raw text', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '23514', message: 'raw db text' } })
    const res = await importExam(INPUT)
    // Failure caught: a swallowed error reported a successful import while the old bank was still live.
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/previous questions are unchanged/i) })
    expect((res as { error: string }).error).not.toContain('raw db text')
  })
})
