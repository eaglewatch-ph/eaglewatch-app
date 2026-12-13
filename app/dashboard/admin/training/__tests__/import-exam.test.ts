import { beforeEach, describe, expect, it, vi } from 'vitest'

// importExam must never delete questions: past attempts keep drawn_question_ids and grading / answer review look the
// questions up by id, so a delete blanks old history and breaks attempts still in progress. The bank is swapped with ONE
// upsert (old active rows retired, new rows live) so a write error leaves the old bank exactly as it was.

type Res = { data?: unknown; error: { code?: string; message?: string } | null }
const h = vi.hoisted(() => ({
  calls: [] as { table: string; op: string; args: unknown[] }[],
  results: {} as Record<string, Res>,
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
  createAdminClient: vi.fn(() => ({
    from: (table: string) => {
      // A chainable, awaitable builder: every method records itself; `await` / .single() settle with the result
      // configured for "<table>.<first op>".
      let first = ''
      const key = () => `${table}.${first}`
      const settle = () => {
        const r = h.results[key()] ?? { data: null, error: null }
        // .range(a, b) pages an array result like PostgREST does
        if (range && Array.isArray(r.data)) return Promise.resolve({ ...r, data: r.data.slice(range[0], range[1] + 1) })
        return Promise.resolve(r)
      }
      const b: any = {}
      let range: [number, number] | null = null
      for (const op of ['select', 'upsert', 'insert', 'update', 'delete', 'eq', 'in', 'order', 'is']) {
        b[op] = (...args: unknown[]) => {
          if (!first) first = op
          h.calls.push({ table, op, args })
          return b
        }
      }
      b.range = (a: number, z: number) => { range = [a, z]; return b }
      b.single = settle
      b.maybeSingle = settle
      b.then = (res: any, rej: any) => settle().then(res, rej)
      return b
    },
  })),
}))

import { importExam } from '../actions'

const INPUT = {
  moduleId: '11111111-1111-4111-8111-111111111111', passPct: 80, drawCount: 2, attemptsBeforeAlert: 3,
  timeLimitSeconds: null, showAnswersPolicy: 'after_pass' as const,
  rawQuestions: 'Q: First new question?\n*A) Yes\nB) No\nHint: think\n\nQ: Second new question?\nA) Up\n*B) Down',
}
const OLD = [
  { id: 'old-1', exam_id: 'ex-1', position: 0, stem: 'Old one', options: [{ key: 'A', text: 'a' }], correct_key: 'A',
    explanation: 'because', hint: 'h1', language: 'en', active: true },
  { id: 'old-2', exam_id: 'ex-1', position: 1, stem: 'Old two', options: [{ key: 'B', text: 'b' }], correct_key: 'B',
    explanation: null, hint: null, language: 'tl', active: true },
]
const questionWrites = () => h.calls.filter((c) => c.table === 'training_exam_questions' && ['upsert', 'insert', 'update', 'delete'].includes(c.op))

beforeEach(() => {
  h.calls.length = 0
  h.results = {
    'training_exams.upsert': { data: { id: 'ex-1' }, error: null },
    'training_exam_questions.select': { data: OLD, error: null },
    'training_exam_questions.upsert': { error: null },
  }
})

describe('importExam keeps old questions (retires, never deletes)', () => {
  it('swaps the bank in one upsert: old rows kept by id with active=false, new rows active with fresh ids, no delete', async () => {
    const res = await importExam(INPUT)
    expect(res).toEqual({ ok: true, data: { imported: 2 } })

    const writes = questionWrites()
    // Failure caught: a hard delete would blank every past attempt's answer review and break in-progress attempts.
    expect(writes.map((w) => w.op)).toEqual(['upsert'])
    const [rows, opts] = writes[0].args as [Record<string, any>[], { onConflict: string }]
    expect(opts).toEqual({ onConflict: 'id' })

    const retired = rows.filter((r) => OLD.some((o) => o.id === r.id))
    expect(retired).toHaveLength(2)
    for (const r of retired) {
      const old = OLD.find((o) => o.id === r.id)!
      expect(r).toEqual({ ...old, active: false }) // full row, so NOT NULL columns and correct_key survive
    }
    const fresh = rows.filter((r) => !OLD.some((o) => o.id === r.id))
    expect(fresh).toHaveLength(2)
    expect(fresh.every((r) => r.active === true && typeof r.id === 'string' && r.exam_id === 'ex-1')).toBe(true)
    expect(new Set(fresh.map((r) => r.id)).size).toBe(2)
    expect(fresh.map((r) => r.stem)).toEqual(['First new question?', 'Second new question?'])
    expect(fresh[0].hint).toBe('think')
    // Failure caught: bulk upsert sends the union of row keys, so a fresh row without `language` went in as NULL into a
    // NOT NULL column and every re-import (old rows present) errored.
    expect(rows.every((r) => typeof r.language === 'string' && r.language.length > 0)).toBe(true)
  })

  it('retires every active question of a bank over 1,000 rows (read pages past the PostgREST cap)', async () => {
    const big = Array.from({ length: 1001 }, (_, i) => ({ ...OLD[0], id: `old-${i}`, position: i }))
    h.results['training_exam_questions.select'] = { data: big, error: null }
    const res = await importExam(INPUT)
    expect(res.ok).toBe(true)
    const [rows] = questionWrites()[0].args as [Record<string, any>[]]
    // Failure caught: an unpaged read stopped at 1,000 rows, leaving old question 1001 active and still drawn.
    expect(rows.filter((r) => r.active === false)).toHaveLength(1001)
  })

  it('a write error leaves the old bank untouched: one upsert tried, nothing deleted, fixed "unchanged" message', async () => {
    h.results['training_exam_questions.upsert'] = { error: { code: '23514', message: 'raw db text' } }
    const res = await importExam(INPUT)
    // Failure caught: the old delete-then-insert left the bank EMPTY when the insert errored.
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/previous questions are unchanged/i) })
    expect((res as { error: string }).error).not.toContain('raw db text')
    expect(questionWrites().map((w) => w.op)).toEqual(['upsert'])
  })

  it('a read error on the current bank stops before any question write', async () => {
    h.results['training_exam_questions.select'] = { data: null, error: { code: '57014', message: 'raw db text' } }
    const res = await importExam(INPUT)
    // Failure caught: retiring against an unread bank would leave old and new questions both live.
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/previous questions are unchanged/i) })
    expect(questionWrites()).toEqual([])
  })
})
